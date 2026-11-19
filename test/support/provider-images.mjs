/** @param {unknown} request @param {string} data */
export function receivedPng(request, data) {
  const url = `data:image/png;base64,${data}`;
  let found = false;
  JSON.stringify(request, (_key, part) => {
    if ((part?.type === "input_image" && part.image_url === url)
      || (part?.type === "image_url" && part.image_url?.url === url)) found = true;
    return part;
  });
  return found;
}
