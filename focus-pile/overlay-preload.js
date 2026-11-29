'use strict'
const { contextBridge, ipcRenderer } = require('electron')
const listen=(channel,fn)=>ipcRenderer.on(channel,(_event,payload)=>fn(payload))
contextBridge.exposeInMainWorld('dugiPileBridge',{
  onSession: fn=>{listen('dugi-pile:session', fn)},
  onCue: fn=>{listen('dugi-pile:cue', fn)},
  onFocus: fn=>{listen('dugi-pile:focus', fn)},
  onHit: fn=>{listen('dugi-pile:hit', fn)},
  occupancy: data=>ipcRenderer.send('dugi-pile:occupancy',data),
  hit: data=>ipcRenderer.send('dugi-pile:hit-reply',data)
})
