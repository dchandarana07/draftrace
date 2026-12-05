import React from 'react'
import ReactDOM from 'react-dom/client'
import { IconContext } from './ui/icons'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import './index.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <IconContext.Provider value={{ weight: 'bold' }}>
    <BrowserRouter>
      <App />
    </BrowserRouter>
    </IconContext.Provider>
  </React.StrictMode>,
)
