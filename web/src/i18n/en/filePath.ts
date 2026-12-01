// filePath 域词条（en）：与 zh/filePath.ts 键集一致。
export const filePath = {
  // Path links and always-visible icons in chat
  link: {
    open: "Open in file panel",
    preview: "Preview",
    quickView: "Quick view",
    noProject: "No active project; cannot resolve a relative path",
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
    close: "Close",
    loadFailed: "Failed to load file",
    notFound: "Path does not exist or is not accessible: {path}",
    isDirectory: "This is a directory; opened in the file panel",
    binary: "Binary file; the browser cannot preview it",
    truncated: "Large file (full size {size}); only the first 2 MB is shown",
    browserCannotPlay: "The browser cannot play this format; download and open it in a local player",
  },
  // Panel outside-project mode (shared by side panel and full page)
  panel: {
    outsideProject: "Outside project",
    readOnlyHint: "Files outside the project are read-only: preview and download only",
    backToProject: "Back to project",
    listLoadFailed: "Failed to load directory",
  },
} as const;
