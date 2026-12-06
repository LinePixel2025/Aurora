import { createApp } from 'vue'
import App from './App.vue'
import '@aurora/shared/browser/theme.css'
import '@aurora/shared/browser/markdown/md.css'
import { bootstrapApp } from '../shared/bootstrap.js'

const app = createApp(App)
// 内部窗口：不需要窗口可见性 / 模式 / 插件状态，只要设置（外观 / 主题）跟随主进程。
await bootstrapApp(app, { trackWindows: false, trackModes: false, trackPlugins: false })
app.mount('#app')
