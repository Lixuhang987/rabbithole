---
status: shipped
date: 2026-11-02
---

# Generation interruption and retry

## Confirmed intent

New-article generation and article Asks support stopping the current attempt
and manually retrying later. Stopping ends the attempt; it does not pause it for
continuation. A failed attempt exposes a Retry button, and the reader decides
when to retry. There is no automatic failure retry.

The change targets these generation paths. Other features that share the path
receive its effects without separate feature-specific handling. Existing failed
note-to-Ask conversions continue to restore the original note. PDF transcription
is outside this change.

The existing [native-conversation decision](../decisions/0002-native-backend-conversations.md)
and [generation contract](backend-session-unification.md) remain relevant:
only successful current attempts bind answer conversations; retries create a
new conversation or fork the original source conversation again.

## Intended behavior

Stopped and failed articles retain partial output for reading and copying, with
an explicit state label. Empty output retains the question and state instead.
Retry reuses the article and its position, clears previous output, and generates
again with the original question, quoted content and attachments. It uses current
model settings and the currently valid source context. Editing the question is
outside this change.

Leaving a document or unloading the page ends its active attempts. Reopening
retains saved output and exposes Retry rather than restarting generation. Failed
and stopped state survive reopening. Incomplete articles cannot be Ask sources.

Canvas cards and reader documents expose Stop generation while running and Retry
after stopping or failure, including after partial output. Folded cards expose
the corresponding action in their menus. Each action affects only its article.

Configuration failures expose their reason and a settings action; fixing settings
does not implicitly retry. Missing source history fails explicitly. No new
generation timeout is introduced.

Frozen snapshots remain read-only, retain partial text, and expose no generation
actions. Only local documents can retain private failure diagnostics.

## Engineering evidence

The current UI already exposes runtime failure retries, but stored article state
does not distinguish active, failed, and stopped attempts. Reopening a pending
root can start generation again, while pending child answers are not restarted.
This asymmetry must be resolved by the reopening policy above.

Browser request cancellation already propagates to the bridge and native turn
interruption. Late events from a stopped or replaced attempt must never change
the article or bind its conversation.

Implementation and verification: [plan](../plans/generation-interruption-retry.md).
