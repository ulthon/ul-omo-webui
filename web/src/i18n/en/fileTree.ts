// fileTree 域词条（en）：与 zh/fileTree.ts 键集一致。
export const fileTree = {
  // 目录树与目录选择（file-tree 本体的加载失败/空态文案；添加项目弹框文案在 login.addProjectDialog）
  tree: {
    loadFailed: "Failed to load directory",
    empty: "Directory is empty",
  },
  preview: {
    loadFailed: "Failed to load file",
    truncatedSuffix: " · truncated",
    insertRef: "Insert reference",
    loadFailedTitle: "Preview failed to load",
    imageFile: "Image file ({mime})",
    imageNoInline: "The read-only API does not deliver binary content, so it cannot be displayed inline; full size {size}",
    binaryFile: "Binary file, content not rendered",
    emptyFile: "Empty file",
    tooLarge: "File is large (full size {size}); only the first 2 MB is shown. Preview is read-only, open the original file in a local editor to view the full content.",
    // git status badge (files-ux-revamp task 11)
    gitModified: "Modified",
    gitAdded: "Added/untracked",
    gitDeleted: "Deleted",
    gitRenamed: "Renamed",
    gitChanged: "Changed",
  },
  // file-picker.tsx @ file picker (task 10)
  picker: {
    title: "Reference files",
    description: "Pick a file to insert an @ path reference (read-only preview)",
    searchPlaceholder: "Fuzzy-search file names or paths…",
    clearSearch: "Clear search",
    indexing: "Indexing files…",
    noMatch: "No matching files",
    backToList: "Back to file list",
    previewEmpty: "Select a file for a read-only preview",
    indexingStatus: "Indexing (search available progressively)",
    indexedCount: { one: "{n} path indexed", other: "{n} paths indexed" },
    enterHint: "Press Enter while searching to insert the first match",
    cancel: "Cancel",
  },
} as const;
