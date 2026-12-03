/** @param {string} nodeVersion @returns {string | undefined} */
export function nodeRuntimeError(nodeVersion) {
  const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(nodeVersion);
  if (version && Number(version[1]) === 26 && Number(version[2]) >= 13) return undefined;
  return `Skills Manager requires Node.js >=26.13.0 <27 (found ${nodeVersion}). ` +
    "OpenTUI requires native FFI (node:ffi) to call its terminal library. Node.js 24 is not supported. " +
    "Switch to a supported Node.js 26.x version. Run node --version in this terminal, then rerun the command.";
}
