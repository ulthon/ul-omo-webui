// files 域词条（en）：与 zh/files.ts 键集一致。
export const files = {
  entry: {
    openAria: "Open file manager",
  },
  page: {
    title: "Files",
    closeAria: "Close file manager",
    placeholder: "File manager under construction",
  },
  project: {
    label: "Project",
    selectAria: "Select project",
    empty: "No registered projects",
  },
  breadcrumb: {
    root: "Root",
  },
  list: {
    heading: "Files",
    name: "Name",
    size: "Size",
    mtime: "Modified",
    type: "Type",
    empty: "This directory is empty",
    loadFailed: "Failed to load directory",
    sortByName: "Sort by name",
    sortBySize: "Sort by size",
    sortByMtime: "Sort by modified time",
    sortByType: "Sort by type",
    notAvailable: "—",
  },
  type: {
    directory: "Directory",
    file: "File",
    symlink: "Symlink",
    other: "Other",
  },
  preview: {
    empty: "Select a file to preview",
  },
  // Top of the files tab: path list from the loaded messages of this session (2026-12-18)
  sessionPaths: {
    title: "Files mentioned in this session",
    count: "{n}",
    empty: "No file paths in the loaded messages",
    dedupe: "Dedupe",
    dedupeHint: "List each path only at its first occurrence",
    olderUnloaded: "Older messages are not loaded, so files in them are not listed",
    lastViewed: "Last viewed",
    locate: "Locate in messages",
    textOnly: "Text only",
    textOnlyHint: "Hide paths from tool cards; keep only paths mentioned in replies",
  },
  edit: {
    button: "Edit",
    backAria: "Back to preview",
    saveButton: "Save",
    dirtyMarker: "Unsaved changes",
    reasonTooLarge: "File exceeds 2 MB and cannot be edited online",
    reasonTruncated: "File was truncated and cannot be edited online",
    reasonBinary: "Binary files cannot be edited online",
    confirmLeave: "You have unsaved changes. Leave anyway?",
    projectSwitchDiscard: "Project switched with the session; unsaved edits were discarded",
    statusSaving: "Saving",
    statusSaved: "Saved",
    statusFailed: "Save failed",
    statusUnavailable: "Saving is unavailable",
    loadFailed: "Failed to load file content",
  },
  // Save conflict dialog (task 9: PUT /api/fs/file 409 file_changed → reload/overwrite, plan contract)
  saveConflict: {
    title: "File changed on disk",
    desc: "The file was modified (by the engine or another source). Reload the latest content, or overwrite it with your local edits.",
    reload: "Reload",
    overwrite: "Overwrite",
  },
  error: {
    projectsLoadFailed: "Failed to load project list",
  },
  toolbar: {
    newFile: "New file",
    newDir: "New folder",
    upload: "Upload",
    refresh: "Refresh",
    showHiddenDirs: "Show noise dirs",
    hideHiddenDirs: "Hide noise dirs",
  },
  menu: {
    download: "Download",
    rename: "Rename",
    move: "Move",
    remove: "Delete",
    uploadHere: "Upload here",
  },
  dialog: {
    newFileTitle: "New file",
    newDirTitle: "New folder",
    nameLabel: "Name (relative to current directory)",
    confirm: "OK",
    cancel: "Cancel",
  },
  // Inline in-place rename (task 9): shared inline input aria
  inline: {
    renameAria: "Rename",
  },
  // Tree-based move picker (task 9 / IS-6): directories-only FileTree target choice
  move: {
    title: "Move",
    targetLabel: "Pick a target directory (click a directory row)",
    destination: "Destination: {path}",
    confirm: "Move",
  },
  upload: {
    queueTitle: "Upload queue",
    uploading: "Uploading",
    done: "Done",
    failed: "Failed",
    canceled: "Canceled",
  },
  confirm: {
    title: "Confirm deletion",
    fileBody: "This will permanently delete the file “{path}”. This cannot be undone.",
    dirBody: "This will permanently delete the directory “{path}” and everything inside it. This cannot be undone.",
    childCount: "The directory contains {count} direct entries.",
    childCountUnknown: "Counting direct entries…",
    confirm: "Delete",
    cancel: "Cancel",
    engineBusy: "The engine is working in this project, please try again later",
  },
  conflict: {
    title: "Target already exists",
    moveDesc: "Target path already exists: {path}",
    uploadDesc: "“{name}” already exists in directory {dir}",
    existingInfo: "Existing entry: {kind}, {size}",
    overwrite: "Overwrite",
    keepBoth: "Keep both",
    cancel: "Cancel",
    keepBothDisabled: "Upload does not support auto-rename yet, cannot keep both",
  },
  resize: {
    leftAriaLabel: "Resize left pane",
    rightAriaLabel: "Resize right pane",
    railTreeAriaLabel: "Resize file tree pane",
    railListAriaLabel: "Resize file list pane",
  },
  // Desktop drag-drop upload (files-ux-revamp task 10 / IS-7): fullscreen overlay + folder-drop notice
  drop: {
    overlayHint: "Drop to upload into {dir}",
    dirUnsupported: "Folders are not supported and were ignored",
  },
  // 窄档单列推入壳（files-ux-revamp 任务 4）：预览层返回列表钮
  narrow: {
    backAria: "Back to list",
  },
  // Toolbar fuzzy quick-open (files-ux-revamp task 7 / IS-3)
  quickOpen: {
    openAria: "Quick open a file",
    placeholder: "Filter paths…",
    noMatch: "No matching files",
    scanning: "Scanning project files…",
  },
  op: {
    createFileFailed: "Failed to create file",
    createDirFailed: "Failed to create folder",
    renameFailed: "Failed to rename",
    moveFailed: "Failed to move",
    deleteFailed: "Failed to delete",
    uploadFailed: "Upload failed",
  },
} as const;
