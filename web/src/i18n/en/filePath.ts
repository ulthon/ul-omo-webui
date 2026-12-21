// filePath 域词条（en）：与 zh/filePath.ts 键集一致。
export const filePath = {
  // Path links and always-visible icons in chat
  link: {
    open: "Open in file panel",
    preview: "Preview",
    quickView: "Quick view",
    noProject: "No active project; cannot resolve a relative path",
    viewed: "Viewed",
  },
  // Quick preview overlay (full-screen modal)
  preview: {
    title: "Quick preview",
    outsideProject: "Outside project",
    download: "Download",
    openInPanel: "Open in panel",
    copyPath: "Copy path",
    pathCopied: "Path copied",
    copyFailed: "Copy failed",
    // Fetch the current file from the server again (reload button in the modal and panel preview headers)
    reload: "Reload",
    close: "Close",
    notFound: "Path does not exist or is not accessible: {path}",
    isDirectory: "This is a directory, not a file",
    binary: "Binary file; the browser cannot preview it",
    truncated: "Large file (full size {size}); only the first 2 MB is shown",
    browserCannotPlay: "The browser cannot play this format; download and open it in a local player",
    decode: "The browser cannot decode this file; download and open it locally",
    serverError: "Server returned an error ({code}); retry later or check the server log",
    forbidden: "No permission to read this file",
    network: "Network interrupted or the server did not respond; try again later",
    // preview / source tabs (html / markdown / svg)
    tabPreview: "Preview",
    tabSource: "Source",
    sandboxedHint: "Sandboxed rendering: scripts run isolated and cannot access your login",
    // group navigation (paths in one reply / note attachments)
    prev: "Previous",
    next: "Next",
    // Switching scope ("this message only" checkbox; unchecked = the whole session, older messages load automatically)
    scopeMessage: "This message",
    scopeHint: "Uncheck to switch across the loaded messages of the whole session",
    textOnly: "Text only",
    textOnlyHint: "Skip paths from tool cards when switching",
    olderUnloadedHint: "Older messages are not loaded, so files in them are not listed",
    // image zoom toolbar
    zoomToolbar: "Image zoom toolbar",
    zoomIn: "Zoom in",
    zoomOut: "Zoom out",
    zoomActual: "1:1 actual pixels",
    zoomReset: "Reset",
    rotateLeft: "Rotate 90° left",
    rotateRight: "Rotate 90° right",
  },
  // Hover preview (chat path links / tool card paths)
  hover: {
    clickToOpen: "Click to open preview",
    clickToReveal: "Click to reveal in the file panel",
    directory: "This is a directory",
    openFull: "Longer content; click to open the full preview",
    kindPdf: "PDF document",
    kindAudio: "Audio file",
    kindVideo: "Video file",
  },
  // Panel outside-project mode (shared by side panel and full page)
  panel: {
    outsideProject: "Outside project",
    readOnlyHint: "Files outside the project are read-only: preview and download only",
    backToProject: "Back to project",
    listLoadFailed: "Failed to load directory",
  },
} as const;
