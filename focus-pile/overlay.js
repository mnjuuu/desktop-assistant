'use strict'
const bridge=window.dugiPileBridge
const pile=window.DugiPile.createPile()
let id=null
window.DugiPile.mountPile(document.getElementById('floor'),pile,{sprite:['dugi-a2-head.png','fall/01-moon.png','fall/02-star-tense.png','fall/03-pink-pillow.png','fall/04-star-crying.png']})
pile.subscribe(({heads})=>bridge.occupancy({present:!!heads.length,id}))
bridge.onSession(next=>{
  if(next===id)return
  id=typeof next==='string'?next:null
  pile.sessionState({id,confirmedActive:!!id})
})
bridge.onCue(cue=>pile.cue(cue))
bridge.onFocus(key=>pile.focus(key,true))
bridge.onHit(({x,y,seq})=>{
  const target=document.elementFromPoint(x,y)
  bridge.hit({seq,solid:!!target?.closest('.dugi-pile-head:not([hidden])')})
})
