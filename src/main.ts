import { createApp, type Plugin } from 'vue'
import NeumorphismUI from '@echolab-auto/ui-frame'
import '@echolab-auto/ui-frame/style.css'
import './styles/app.scss'
import App from './App.vue'

const app = createApp(App)
// ui-frame 的默认导出在 d.ts 里是 `{ install, version }` 对象，与 Vue 的
// `Plugin` 函数签名不完全对齐（库侧类型待修）。这里显式收窄，避免在调用点
// 静默丢掉类型安全。
app.use(NeumorphismUI as unknown as Plugin)
app.mount('#app')
