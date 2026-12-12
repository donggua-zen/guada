/** Windows 使用面板内自绘按钮；macOS/Linux 继续使用各自的原生控制。 */
export const isWindowsTitlebar = typeof window !== 'undefined' && window.electronAPI?.platform === 'win32'
