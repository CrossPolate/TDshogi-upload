/* offline.html 专用（CSP 不允许内联脚本）：网络恢复后自动回到原来的页面 */
'use strict';
window.addEventListener('online', () => window.location.reload());
