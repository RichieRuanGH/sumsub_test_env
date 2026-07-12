// 共享 DOM 快捷工具，供 travel-rule.js / test-cases.js / api-tester.js 使用
// Shared DOM shortcut utilities, used by travel-rule.js / test-cases.js / api-tester.js
const g = id => document.getElementById(id);
const v = id => g(id)?.value?.trim() ?? '';
