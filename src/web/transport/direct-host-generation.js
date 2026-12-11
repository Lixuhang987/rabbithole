import { BACKEND_CONVERSATION, normalizeBackendConversation, sameBackendConversation } from "../../core/conversation.js";
import { MAX_ASK_ATTACHMENTS } from "../../core/attachments.js";
import { validateImageAssetName } from "../../core/assets.js";
import { isNoteNode } from "../../core/hole/ask.js";
import { Run } from "../../core/hole/run.js";
import { buildNodeAnsweredEvent } from "../../core/hole-host.js";
import { randomId } from "../../core/utils.js";
import { ProviderError, normalizeProviderError } from "../provider/errors.js";
import { DirectHostBase } from "./direct-host-base.js";
import {
  blobToDataUrl,
  branchAnsweredFields,
  continuedMarkdown,
  fallbackTitleForNode,
  generationDocEvents,
  isAuthError,
  rawOrigin,
  resetMarkdownForRun,
  rootAnsweredFields,
  rootQuestionForNode,
  rootQuestionMarkdown,
  titleFromMarkdown,
} from "./direct-host-values.js";

/** Provider generation, retries, error routing, and context assembly. */
export class DirectHostGeneration extends DirectHostBase {
  async handleBranchRequest(payload) {
    const parentId = payload.parent_id === null ? null : String(payload.parent_id || "");
    const nodeId = String(payload.node_id || "");
    if (parentId !== null && this.state.nodes.get(parentId)?.status === "pending") {
      throw new Error("Complete the source article before asking a follow-up.");
    }
    const replacedNote = this.state.nodes.get(nodeId);
    if (isNoteNode(replacedNote)) this.noteConversions.set(nodeId, replacedNote);
    let result;
    try {
      result = this.dispatch({ ...payload, type: "branch_request" }, { now: new Date().toISOString() });
    } catch (error) {
      this.noteConversions.delete(nodeId);
      throw error;
    }
    const node = result.createdNode;
    this.startAnswer(node.id, { afterSave: true, quickAsk: payload.quick_ask === true });
    await this.flushSave();
    return { ok: true, node_id: node.id, request_id: payload.request_id };
  }

  async handleNodeCreate(payload) {
    const result = await this.engine.nodeCreate(payload);
    this.state = this.engine.state;
    return result;
  }

  async handleExtensionsPatch(payload) {
    const result = this.applyPersistedBrowserEvent(payload);
    this.emit({ type: "node_extensions_patch", node_id: payload.node_id, namespace: payload.namespace, value: payload.value });
    await this.flushSave();
    return result;
  }

  handleRetry(payload) {
    const node = this.state.nodes.get(String(payload.node_id || ""));
    if (!node || node.status !== "pending" || this.abortByNode.has(node.id)) return { ok: true };
    const reset = !node.extensions?.generation?.session;
    if (node.id === this.state.root_id && rootQuestionForNode(node)) {
      this.startRootAnswer({ reset });
      return { ok: true };
    }
    this.startAnswer(node.id, { reset, withoutAttachment: payload.without_attachment === true });
    return { ok: true };
  }

  setGenerationState(nodeId, value, { clearSession = false } = {}) {
    const { session, quick_ask } = this.state.nodes.get(nodeId)?.extensions?.generation || {};
    const event = { type: "node_extensions_patch", node_id: nodeId, namespace: "generation",
      value: { ...(session && !clearSession ? { session } : {}), ...(quick_ask ? { quick_ask } : {}), ...value } };
    this.dispatch(event);
    this.emit(event);
    this.scheduleSave();
  }

  recordGenerationSession(nodeId, controller, session) {
    if (!this.isCurrentAttempt(nodeId, controller)) return;
    const previous = this.state.nodes.get(nodeId)?.extensions?.generation?.session;
    if (!sameBackendConversation(previous, session)) this.setGenerationState(nodeId, { state: "running", session });
  }

  async handleStop(payload) {
    this.stopAnswer(String(payload.node_id || ""));
    await this.flushSave();
    return { ok: true };
  }

  stopAnswer(nodeId) {
    const controller = this.abortByNode.get(nodeId);
    if (!controller) return;
    this.abortByNode.delete(nodeId);
    controller.abort();
    const node = this.state.nodes.get(nodeId);
    if (node?.status === "pending") this.setGenerationState(nodeId, { state: "stopped" });
  }

  stopAllAnswers() {
    for (const nodeId of [...this.abortByNode.keys()]) this.stopAnswer(nodeId);
  }

  async recoverInterruptedAnswers() {
    for (const node of this.state.nodes.values()) {
      if (node.status === "pending" && !this.abortByNode.has(node.id)
        && !["stopped", "failed"].includes(node.extensions?.generation?.state)) {
        this.setGenerationState(node.id, { state: "stopped" });
      }
    }
    await this.flushSave();
  }

  isCurrentAttempt(nodeId, controller) {
    const current = this.abortByNode.get(nodeId);
    const node = this.state.nodes.get(nodeId);
    return !this.disposed && !controller.signal.aborted && node?.status === "pending"
      && (!current || current === controller)
      && !["stopped", "failed"].includes(node.extensions?.generation?.state);
  }

  async handleDeleteNode(payload) {
    const targetId = String(payload.node_id || "");
    if (!targetId || targetId === this.state.root_id) return { ok: false, error: "The starting document can't be removed" };
    if (!this.state.nodes.has(targetId)) return { ok: true, deleted: [] };

    const result = await this.engine.deleteNode(targetId, {
      beforeDelete: (ids) => {
        for (const id of ids) {
          this.abortByNode.get(id)?.abort();
          this.abortByNode.delete(id);
          this.noteConversions.delete(id);
        }
      },
    });
    this.state = this.engine.state;
    return result;
  }

  dispatch(event, options) {
    if (event.type === "node_search_status") {
      this.emit(event);
      return {};
    }
    const effects = this.engine.dispatch(event, options);
    this.state = this.engine.state;
    return effects;
  }

  applyPersistedBrowserEvent(payload) {
    const result = this.engine.applyPersistedEvent(payload);
    this.state = this.engine.state;
    return result;
  }

  startAnswer(nodeId, { reset = false, withoutAttachment = false, afterSave = false, quickAsk = false, restarted = false } = {}) {
    if (this.disposed) return;
    const node = this.state.nodes.get(nodeId);
    if (!node || node.status !== "pending") return;

    const controller = new AbortController();
    const previous = this.abortByNode.get(nodeId);
    if (previous) previous.abort();
    this.abortByNode.set(nodeId, controller);
    this.setGenerationState(nodeId, { state: "running", ...(quickAsk ? { quick_ask: true } : {}) });

    if (reset) {
      this.dispatchProgress(nodeId, "", { emit: true });
    }

    queueMicrotask(async () => {
      try {
        if (afterSave) await this.flushSave();
        await this.runAnswer(nodeId, controller, { withoutAttachment });
      } catch (err) {
        this.handleAnswerError(nodeId, err, controller.signal, { restarted, withoutAttachment });
      }
    });
  }

  startRootAnswer({ reset = false, restarted = false } = {}) {
    if (this.disposed) return false;
    const node = this.state.nodes.get(this.state.root_id);
    const question = rootQuestionForNode(node);
    if (!node || node.status !== "pending" || !question) return false;

    const controller = new AbortController();
    const previous = this.abortByNode.get(node.id);
    if (previous) previous.abort();
    this.abortByNode.set(node.id, controller);
    this.setGenerationState(node.id, { state: "running" });

    if (reset) {
      this.dispatchProgress(node.id, "", { emit: true });
    }

    queueMicrotask(() => this.runRootAnswer(node.id, question, controller).catch((err) => {
      this.handleAnswerError(node.id, err, controller.signal, { restarted });
    }));
    return true;
  }

  async runRootAnswer(nodeId, question, controller) {
    if (!this.isCurrentAttempt(nodeId, controller)) return;
    const node = this.state.nodes.get(nodeId);
    if (!node || node.status !== "pending") return;
    if (!this.provider) {
      throw new ProviderError(this.providerRequiredError?.message || "Connect the bridge and choose a model to keep asking.", {
        status: 401,
        code: this.providerRequiredError?.code || "setup_incomplete",
        retryable: true,
      });
    }

    const provider = this.provider;
    const run = this.createRun({ ...node, markdown: "" }, node.title || "Untitled");
    const questionMarkdown = rootQuestionMarkdown(question);
    const session = node.extensions?.generation?.session;
    const previousMarkdown = session ? node.markdown : "";
    const articleMarkdown = (markdown) => previousMarkdown ? continuedMarkdown(previousMarkdown, markdown) : questionMarkdown + markdown;
    const generation = session
      ? provider.continueAnswer({ nodeId, session }, controller.signal)
      : provider.authorExplainer({ question, nodeId }, controller.signal);
    for await (const docEvent of generationDocEvents(generation, run, {
      nodeId,
      onSession: (reference) => this.recordGenerationSession(nodeId, controller, reference),
      progressFields: { base_url: node.base_url, base_url_source: node.base_url_source },
      answeredFields: () => rootAnsweredFields(this.state.nodes.get(nodeId)),
      beforeComplete: (activeRun) => {
        // Deliberate asymmetry: branches accept an empty stream, but a root
        // explainer preserves the existing empty/whitespace rejection surface.
        if (!activeRun.snapshot().markdown.trim()) throw new Error("The provider returned an empty document.");
        activeRun.accept({
          type: "title",
          title: titleFromMarkdown(articleMarkdown(activeRun.snapshot().markdown)) || this.state.nodes.get(nodeId)?.title || "Untitled",
        });
      },
    })) {
      if (!this.isCurrentAttempt(nodeId, controller)) return;
      if (docEvent.type === "node_progress" || docEvent.type === "node_answered") {
        docEvent.markdown = articleMarkdown(docEvent.markdown);
      }
      this.dispatch(docEvent);
      if (docEvent.type === "node_progress") {
        const current = this.state.nodes.get(nodeId);
        this.emit({ ...docEvent, markdown: current.markdown });
        this.scheduleSave();
      }
    }
    const title = this.state.nodes.get(nodeId).title;
    if (nodeId === this.state.root_id) {
      this.dispatch({ type: "hole_title", title });
      this.title = title;
    }
    const finalNode = this.state.nodes.get(nodeId);
    this.abortByNode.delete(nodeId);
    this.emit(buildNodeAnsweredEvent(finalNode, { parent_id: null }));
    this.emitConversation(finalNode);
    await this.flushSave();
    await this.onRootAnswered?.(finalNode);
  }

  /**
   * Creates a new independent root tree on the current canvas (no parent fork),
   * used when highlighting text inside a Learning Atlas Continent overview.
   * @param {string} question
   */
  async createStandaloneRootExplainer(question) {
    if (this.disposed) return null;
    const cleanQuestion = String(question || "").trim();
    if (!cleanQuestion) return null;
    let maxY = 0;
    for (const existing of this.state.nodes.values()) {
      const bottom = (existing.position?.y || 0) + (existing.size?.h || 540);
      if (bottom > maxY) maxY = bottom;
    }
    const nodeId = randomId("root");
    this.dispatch(
      {
        type: "branch_request",
        request_id: randomId("req"),
        node_id: nodeId,
        parent_id: null,
        selected_text: "",
        question: cleanQuestion,
        lens: null,
        anchor: null,
        branch_type: "followup",
        position: { x: 0, y: maxY > 0 ? maxY + 120 : 0 },
        size: { w: 560, h: 620 },
      },
      { now: new Date().toISOString() },
    );
    await this.flushSave();
    const controller = new AbortController();
    const previous = this.abortByNode.get(nodeId);
    if (previous) previous.abort();
    this.abortByNode.set(nodeId, controller);
    this.setGenerationState(nodeId, { state: "running" });
    queueMicrotask(() =>
      this.runRootAnswer(nodeId, cleanQuestion, controller).catch((err) => {
        this.handleAnswerError(nodeId, err, controller.signal, {});
      }),
    );
    return nodeId;
  }

  async runAnswer(nodeId, controller, { withoutAttachment = false } = {}) {
    if (!this.isCurrentAttempt(nodeId, controller)) return;
    const node = this.state.nodes.get(nodeId);
    if (!node || node.status !== "pending") return;
    const quickAsk = node.extensions?.generation?.quick_ask === true;
    const provider = quickAsk ? this.quickAskProvider : this.provider;
    if (!provider) {
      if (quickAsk) throw new ProviderError("Choose a Quick Ask model in Model settings.", { code: "quick_ask_model_required" });
      throw new ProviderError(this.providerRequiredError?.message || "Connect the bridge and choose a model to keep asking.", {
        status: 401,
        code: this.providerRequiredError?.code || "setup_incomplete",
        retryable: true,
      });
    }

    const session = node.extensions?.generation?.session;
    const fallbackTitle = fallbackTitleForNode(node);
    let generation;
    if (session) {
      generation = provider.continueAnswer({ nodeId, session }, controller.signal);
    } else {
      const context = this.buildBranchContext(node);
      if (!withoutAttachment) await this.attachBranchImage(node, context);
      const association = this.state.nodes.get(context.parent_id)?.extensions?.[BACKEND_CONVERSATION];
      const conversation = normalizeBackendConversation(association);
      if (association != null && !conversation) throw new ProviderError("The source article has an invalid session reference.", { code: "conversation_invalid" });
      if (!this.isCurrentAttempt(nodeId, controller)) return;
      generation = provider.answerBranch({ ...context, conversation }, controller.signal);
    }
    const run = this.createRun(session ? { ...node, markdown: "" } : this.state.nodes.get(nodeId), fallbackTitle);
    for await (const docEvent of generationDocEvents(generation, run, {
      nodeId,
      onSession: (reference) => this.recordGenerationSession(nodeId, controller, reference),
      progressFields: { base_url: node.base_url, base_url_source: node.base_url_source },
      answeredFields: () => branchAnsweredFields(this.state.nodes.get(nodeId)),
    })) {
      if (!this.isCurrentAttempt(nodeId, controller)) return;
      if (session && (docEvent.type === "node_progress" || docEvent.type === "node_answered")) {
        docEvent.markdown = continuedMarkdown(node.markdown, docEvent.markdown);
      }
      this.dispatch(docEvent);
      if (docEvent.type === "node_progress") {
        this.emit({ ...docEvent, markdown: this.state.nodes.get(nodeId).markdown });
        this.scheduleSave();
      }
    }

    // Branches deliberately accept an empty provider stream: completion uses
    // the fallback title and empty/reset markdown. Root generation still rejects.
    const finalNode = this.state.nodes.get(nodeId);
    this.abortByNode.delete(nodeId);
    this.noteConversions.delete(nodeId);
    this.emit(buildNodeAnsweredEvent(finalNode));
    this.emitConversation(finalNode);
    await this.flushSave();
  }

  emitConversation(node) {
    const conversation = normalizeBackendConversation(node?.extensions?.[BACKEND_CONVERSATION]);
    if (conversation) this.emit({ type: "node_extensions_patch", node_id: node.id, namespace: BACKEND_CONVERSATION, value: conversation });
  }

  async attachBranchImage(node, context) {
    const pastedAssets = [];
    for (const rawName of Array.isArray(node.origin?.attachment_assets) ? node.origin.attachment_assets : []) {
      try { pastedAssets.push(validateImageAssetName(rawName)); } catch {}
      if (pastedAssets.length === MAX_ASK_ATTACHMENTS) break;
    }
    if (pastedAssets.length) {
      const attachments = [];
      for (const name of pastedAssets) {
        try {
          const blob = await this.store.getAsset(this.holeId, name);
          if (blob) attachments.push({ kind: "image", data_url: await blobToDataUrl(blob), source: "pasted_image", name });
        } catch {}
      }
      if (attachments.length) context.attachments = attachments;
      return;
    }
  }

  createRun(node, fallbackTitle = fallbackTitleForNode(node)) {
    return new Run({
      id: this.mintRunId(),
      initialMarkdown: resetMarkdownForRun(node),
      fallbackTitle,
    });
  }

  handleAnswerError(nodeId, err, signal, { restarted = false, withoutAttachment = false } = {}) {
    const active = this.abortByNode.get(nodeId);
    if (this.disposed || signal?.aborted || (active && active.signal !== signal)) return;
    const lifecycle = this.state.nodes.get(nodeId)?.extensions?.generation?.state;
    if (["stopped", "failed"].includes(lifecycle)) return;
    if (active?.signal === signal) this.abortByNode.delete(nodeId);
    const node = this.state.nodes.get(nodeId);
    if (!node || node.status !== "pending") return;
    const normalized = normalizeProviderError(err);
    if (normalized.code === "native_retryable") {
      this.setGenerationState(nodeId, { state: "running" }, { clearSession: true });
      if (!restarted) {
        if (node.id === this.state.root_id && rootQuestionForNode(node)) this.startRootAnswer({ reset: true, restarted: true });
        else this.startAnswer(nodeId, { reset: true, restarted: true, withoutAttachment });
        return;
      }
      this.dispatchProgress(nodeId, "", { emit: true });
    }
    const replacedNote = this.noteConversions.get(nodeId);
    if (replacedNote) {
      this.noteConversions.delete(nodeId);
      this.state.nodes.set(nodeId, replacedNote);
      this.emit({ type: "node_error", node_id: nodeId, message: normalized.message,
        code: normalized.code, retryable: false, restore_note: true });
      this.scheduleSave();
      return;
    }
    this.setGenerationState(nodeId, { state: "failed", message: normalized.message, code: normalized.code });
    if (isAuthError(normalized)) {
      this.onAuthRequired?.({ node, error: normalized, retry: () => this.handleRetry({ node_id: nodeId }) });
    } else if (["network", "agent_signed_out", "agent_missing", "model_unknown", "quick_ask_model_required", "model_no_images", "payload_too_large", "turn_failed", "web_search_failed", "conversation_unavailable", "conversation_invalid", "conversation_incomplete", "native_retryable"].includes(normalized.code)) {
      this.onProviderFailure?.({
        node,
        error: normalized,
        retry: ({ withoutAttachment = false } = {}) => this.handleRetry({ node_id: nodeId, without_attachment: withoutAttachment }),
      });
    }
    this.emit({
      type: "node_error",
      node_id: nodeId,
      message: normalized.message,
      code: normalized.code,
      retryable: normalized.retryable,
      markdown: this.state.nodes.get(nodeId)?.markdown || "",
    });
    this.scheduleSave();
  }

  dispatchProgress(nodeId, markdown, { emit = false } = {}) {
    const node = this.state.nodes.get(nodeId);
    if (!node || node.status !== "pending") return;
    // Deliberately untagged: this is a one-shot retry reset/replacement, not
    // generation progress, so Run ordering does not apply.
    this.dispatch({
      type: "node_progress",
      node_id: nodeId,
      markdown,
      base_url: node.base_url,
      base_url_source: node.base_url_source,
    });
    const current = this.state.nodes.get(nodeId);
    if (emit) {
      // This mirrors the deliberately untagged reset above to the local UI; it
      // is not a streamed generation event and must not claim a run identity.
      this.emit({
        type: "node_progress",
        node_id: nodeId,
        markdown: current.markdown,
        base_url: current.base_url,
        base_url_source: current.base_url_source,
      });
    }
    this.scheduleSave();
  }

  buildBranchContext(node) {
    const parent = this.state.nodes.get(node.parent_id ?? this.state.root_id);
    return {
      node_id: node.id,
      parent_id: parent?.id || null,
      parent_title: parent?.title || "Untitled",
      parent_markdown: parent?.markdown || "",
      selected_text: node.parent_id == null ? "" : (node.origin?.selected_text || ""),
      question: node.origin?.question || "",
      ...(node.extensions?.generation?.quick_ask === true ? { quick_ask: true } : {}),
      lens: node.origin?.lens || null,
      instruction: node.origin?.instruction || null,
      anchor: node.origin?.anchor || null,
    };
  }

}
