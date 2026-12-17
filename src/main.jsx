import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import bridge from '@vkontakte/vk-bridge'
import { initializeBridge } from './vk-initialization.js'

const launchParams = window.location.search.slice(1)
const query = new URLSearchParams(launchParams)
const insideVk = query.has('vk_user_id') || query.has('sign') || bridge.isEmbedded()

if (insideVk) {
  // Start the handshake even while the user is still reviewing the documents.
  void initializeBridge().catch(() => {})
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App insideVk={insideVk} launchParams={launchParams} />
  </StrictMode>,
)
