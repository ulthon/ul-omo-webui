// filePath 域词条（zh-CN）：聊天路径链接、快速预览层、面板项目外模式（2026-12-01 聊天路径预览）。
export const filePath = {
  // 聊天里的路径链接与常显图标
  link: {
    open: "在文件面板中打开",
    preview: "预览",
    quickView: "快速查看",
    noProject: "没有活跃项目，无法定位相对路径",
    viewed: "已看过",
  },
  // 快速预览层（全屏模态）
  preview: {
    title: "快速预览",
    outsideProject: "项目外",
    download: "下载",
    openInPanel: "在面板中打开",
    copyPath: "复制路径",
    pathCopied: "路径已复制",
    copyFailed: "复制失败",
    // 重新从服务端取当前文件（弹框与面板预览头部的刷新钮）
    reload: "刷新",
    close: "关闭",
    notFound: "路径不存在或不可访问：{path}",
    isDirectory: "这是一个目录，不是文件",
    binary: "二进制文件，浏览器无法预览",
    truncated: "文件较大（完整 {size}），仅显示前 2 MB",
    browserCannotPlay: "浏览器不支持播放此格式，可下载后用本地播放器打开",
    decode: "浏览器无法解码这个文件，可下载后用本地软件打开",
    serverError: "服务端返回错误（{code}），稍后重试或查看服务端日志",
    forbidden: "没有权限读取这个文件",
    network: "网络中断或服务未响应，请稍后重试",
    // 预览 / 源码页签（html / markdown / svg）
    tabPreview: "预览",
    tabSource: "源码",
    sandboxedHint: "沙箱渲染：脚本隔离运行，无法访问登录态",
    // 成组切换（聊天同回复内路径 / 笔记附件）
    prev: "上一个",
    next: "下一个",
    // 切换范围（“只看本消息”复选框；取消 = 整个会话已加载的消息）
    scopeMessage: "只看本消息",
    scopeHint: "取消后在整个会话已加载的消息里切换",
    // 只看正文（2026-12-19，预览框自己的记忆，与右栏开关独立）
    textOnly: "只看正文",
    textOnlyHint: "左右切换时跳过工具卡片上的路径",
    olderUnloadedHint: "更早的消息还没加载，那里的文件不在列表里",
    // 图片缩放工具条
    zoomToolbar: "图片缩放工具条",
    zoomIn: "放大",
    zoomOut: "缩小",
    zoomActual: "1:1 实际像素",
    zoomReset: "复位",
    rotateLeft: "左转 90 度",
    rotateRight: "右转 90 度",
  },
  // 悬停小窗预览（聊天路径链接 / 工具卡片路径）
  hover: {
    clickToOpen: "点击打开预览",
    clickToReveal: "点击定位到文件面板",
    directory: "这是一个目录",
    openFull: "内容较长，点击打开完整预览",
    kindPdf: "PDF 文档",
    kindAudio: "音频文件",
    kindVideo: "视频文件",
  },
  // 面板项目外模式（侧面板 / 全屏页共用）
  panel: {
    outsideProject: "项目外",
    readOnlyHint: "项目外文件只读：可预览和下载，不可编辑",
    backToProject: "返回项目",
    listLoadFailed: "目录加载失败",
  },
} as const;
