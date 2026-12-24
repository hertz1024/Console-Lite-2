import { createApp } from 'vue'
import App from './App.vue'
import './style.css'

// Only the Cloud desktop windows install this preload bridge.
if ((window as Window & { consoleLiteCloud?: boolean }).consoleLiteCloud === true) {
  createApp(App).mount('#app')
} else {
  document.getElementById('app')!.textContent = '请使用 Console Lite 2 Cloud 桌面客户端。'
}
