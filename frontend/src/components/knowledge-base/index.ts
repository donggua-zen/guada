/**
 * KnowledgeBase 模块导出
 *
 * 只导真正被外部使用的组件；模块内部互相引用请用相对路径直连，
 * 避免 index 变成"什么都导出一遍"的死代码温床。
 */

export { default as KnowledgeBasePage } from './KnowledgeBasePage.vue'
export { default as KBFileUploader } from './KBFileUploader.vue'
export { default as KBTreePanel } from './KBTreePanel.vue'
export { default as KBPreviewPanel } from './KBPreviewPanel.vue'
export { default as KBPreviewBody } from './KBPreviewBody.vue'
export { default as KBSearchPanel } from './KBSearchPanel.vue'
export { default as KBSearchDialog } from './KBSearchDialog.vue'
export { default as UploadTaskModal } from './UploadTaskModal.vue'
