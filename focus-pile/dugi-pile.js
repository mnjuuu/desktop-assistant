(function(root){
  'use strict';
  const CUE=new Set(['deliberate-reopen','continue']);
  function createPile({max=24,clearAfterMs=60000,clock=globalThis,random=Math.random}={}){
    if(!Number.isInteger(max)||max<7||max>24||!Number.isFinite(clearAfterMs)||clearAfterMs<=0)
      throw new RangeError('Invalid pile limits');
    let enabled=true, session=null, heads=[], signal=0, ttl=null, focusing=false, serial=0, destroyed=false;
    const listeners=new Set(), recent=new Set();
    const snapshot=()=>({enabled,active:!!session,heads:heads.slice(),focusing});
    const publish=()=>{for(const fn of [...listeners])fn(snapshot());};
    const cancel=()=>{++signal;if(ttl!==null)clock.clearTimeout(ttl);ttl=null;};
    const reset=()=>{cancel();heads=[];recent.clear();focusing=false;};
    function focus(currentId,isFocused){
      if(destroyed||!enabled||!session||currentId!==session)return false;
      if(!isFocused){cancel();focusing=false;publish();return true;}
      if(focusing)return true;
      focusing=true;
      if(heads.length){
        const key=++signal;
        ttl=clock.setTimeout(()=>{
          if(key!==signal||!enabled||!session||currentId!==session||!focusing)return;
          ttl=null; heads=[];publish();
        },clearAfterMs);
      }
      publish();return true;
    }
    return {
      snapshot,
      setEnabled(value){if(destroyed)return;const next=value===true;if(enabled===next)return;enabled=next;reset();publish();},
      sessionState({id,confirmedActive}={}){
        if(destroyed)return;
        const next=confirmedActive===true&&typeof id==='string'&&id.trim()?id:null;
        if(next===session)return;
        session=next;reset();publish();
      },
      focus,
      cue({sessionId,eventId,type}={}){
        if(destroyed||!enabled||!session||sessionId!==session||!CUE.has(type)||typeof eventId!=='string'||!eventId||recent.has(eventId))return false;
        recent.add(eventId);
        if(recent.size>128)recent.delete(recent.values().next().value);
        cancel();focusing=false;
        const n=5+Math.min(2,Math.max(0,Math.floor(random()*3)));
        while(heads.length+n>max)heads.shift();
        for(let i=0;i<n;i++)heads.push(++serial);
        publish();return true;
      },
      dismiss(id){
        const next=heads.filter(h=>h!==id);
        if(next.length===heads.length)return false;
        heads=next;if(!heads.length)cancel();publish();return true;
      },
      subscribe(fn){
        if(destroyed)throw new Error('Pile disposed');
        listeners.add(fn);fn(snapshot());return()=>listeners.delete(fn);
      },
      dispose(){if(destroyed)return;destroyed=true;session=null;reset();publish();listeners.clear();}
    };
  }
  // 머리 크기 2.5배 — 공간·중력·튀는 속도도 같이 키워 떨어지는 느낌 유지
  const HEAD=2.5, MOTION=1.6;
  const FIELD={w:480,h:380}, STEP=1/120;
  const clamp=(v,min,max)=>Math.max(min,Math.min(max,v));
  function createPhysics({random=Math.random}={}){
    let balls=[], elapsed=0, quiet=0, remaining=0;
    const spawn=(id,i)=>{
      const r=(17+random()*2)*HEAD;
      const x=r+random()*(FIELD.w-2*r);
      return {id,r,x,y:r+2,vx:(random()-.5)*190*MOTION,vy:0,angle:(random()-.5)*.65,
        spin:(random()-.5)*6,at:elapsed+.025+i*.055+random()*.055,air:true,live:false};
    };
    function sync(ids){
      const next=new Set(ids), old=new Set(balls.map(b=>b.id));
      const before=balls.length;
      balls=balls.filter(b=>next.has(b.id));
      let n=0;
      for(const id of ids)if(!old.has(id))balls.push(spawn(id,n++));
      if(n||balls.length!==before){quiet=0;remaining=6;}
    }
    function boundaries(b,rolling=false){
      if(b.x<b.r){b.x=b.r;if(b.vx<0){b.vx*=-.46;b.spin+=b.vx/b.r*.36;}}
      if(b.x>FIELD.w-b.r){b.x=FIELD.w-b.r;if(b.vx>0){b.vx*=-.46;b.spin+=b.vx/b.r*.36;}}
      if(b.y<b.r){b.y=b.r;b.vy=Math.max(0,b.vy);}
      if(b.y>=FIELD.h-b.r){
        b.y=FIELD.h-b.r;
        if(b.vy>0)b.vy=b.vy>37*MOTION?-b.vy*(b.air?.39:.25):0;
        b.air=false;
        if(rolling){b.vx*=.967;b.spin=.76*b.spin+.24*b.vx/b.r;}
      }
    }
    function collide(a,b){
      let dx=b.x-a.x,dy=b.y-a.y,d=Math.hypot(dx,dy),over=a.r+b.r-d;
      if(over<=0)return;
      let nx=d>1e-6?dx/d:1,ny=d>1e-6?dy/d:0;
      const push=Math.max(0,over-.04)*.49;
      a.x-=nx*push;a.y-=ny*push;b.x+=nx*push;b.y+=ny*push;
      const dvx=b.vx-a.vx,dvy=b.vy-a.vy,v=dvx*nx+dvy*ny;
      if(v>=0)return;
      const j=-(1+(v< -24*MOTION?.26:0))*v*.5;
      a.vx-=j*nx;a.vy-=j*ny;b.vx+=j*nx;b.vy+=j*ny;
      const shear=clamp((dvx*-ny+dvy*nx)*.12,-j*.4,j*.4);
      a.vx-=shear*ny;a.vy+=shear*nx;b.vx+=shear*ny;b.vy-=shear*nx;
      a.spin+=shear/a.r*.34;b.spin+=shear/b.r*.34;
    }
    function step(){
      if(remaining<=0||!balls.length)return false;
      elapsed+=STEP; remaining-=STEP;
      const live=[];
      for(const b of balls){
        if(!b.live&&elapsed<b.at)continue;
        b.live=true;live.push(b);
        b.vy+=980*MOTION*STEP;b.vx*=.997;b.spin*=.990;
        b.x+=b.vx*STEP;b.y+=b.vy*STEP;
        b.angle=(b.angle+b.spin*STEP)%(2*Math.PI);
        boundaries(b);
      }
      for(let p=0;p<4;p++){
        for(let i=0;i<live.length;i++)for(let j=i+1;j<live.length;j++)collide(live[i],live[j]);
        for(const b of live)boundaries(b,p===3);
      }
      if(live.length===balls.length&&live.every(b=>Math.hypot(b.vx,b.vy)<11*MOTION&&Math.abs(b.spin)<.22))quiet+=STEP;
      else quiet=0;
      if(quiet>.34||remaining<=0){
        for(const b of balls){b.vx=b.vy=b.spin=0;}
        remaining=0;
      }
      return remaining>0;
    }
    return {sync,step,view:()=>balls.map(({id,x,y,r,angle,live})=>({id,x,y,r,angle,live})),running:()=>remaining>0&&balls.length>0};
  }
  function mountPile(container,pile,{sprite='src/dugi-a2-head.png'}={}){
    const doc=container.ownerDocument, win=doc.defaultView??globalThis;
    const layer=doc.createElement('div');
    layer.className='dugi-pile';layer.setAttribute('aria-label','두기 쌓임');
    const arena=doc.createElement('div');arena.className='dugi-pile-arena';layer.append(arena);container.append(layer);
    const buttons=new Map(), physics=createPhysics();
    // 여러 그림이면 주머니에서 섞어 꺼내기 — 한 번 떨어질 때 골고루 섞여 나옴
    const sprites=Array.isArray(sprite)?sprite.filter(Boolean):[sprite];
    let bag=[];
    const nextSprite=()=>{ if(!bag.length){ bag=sprites.slice(); for(let i=bag.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[bag[i],bag[j]]=[bag[j],bag[i]];} } return bag.pop(); };
    const reduced=win.matchMedia?.('(prefers-reduced-motion: reduce)');
    const request=win.requestAnimationFrame?.bind(win)??(fn=>win.setTimeout(()=>fn(Date.now()),16));
    const cancelFrame=win.cancelAnimationFrame?.bind(win)??win.clearTimeout.bind(win);
    let frame=null,prev=null,debt=0;
    function draw(){
      for(const b of physics.view()){
        const button=buttons.get(b.id);if(!button)continue;
        button.hidden=!b.live;
        button.style.width=(b.r*2)+'px';button.style.height=(b.r*2)+'px';
        button.style.transform='translate3d('+(b.x-b.r)+'px,'+(b.y-b.r)+'px,0) rotate('+b.angle+'rad)';
      }
    }
    function update(ts){
      frame=null;
      debt+=prev===null?STEP:clamp((ts-prev)/1000,0,.05);prev=ts;
      while(debt>=STEP){physics.step();debt-=STEP;}
      draw();
      if(physics.running())frame=request(update);
      else{prev=null;debt=0;}
    }
    const fit=()=>{
      const host=container.getBoundingClientRect?.();
      if(host)arena.style.setProperty('--pile-scale', String(Math.min(1,Math.max(0,(host.width-24)/FIELD.w),Math.max(0,(host.height-24)/FIELD.h))));
    };
    const resize=win.ResizeObserver?new win.ResizeObserver(fit):null;
    resize?.observe(container);fit();
    const off=pile.subscribe(({heads})=>{
      for(const [id,button] of buttons)if(!heads.includes(id)){button.remove();buttons.delete(id);}
      for(const id of heads){
        if(buttons.has(id))continue;
        const button=doc.createElement('button');
        button.type='button';button.className='dugi-pile-head';button.hidden=true;
        button.setAttribute('aria-label','두기 얼굴 하나 치우기');
        const img=doc.createElement('img');img.src=nextSprite();img.alt='';img.draggable=false;button.append(img);
        button.addEventListener('click',e=>{e.stopPropagation();pile.dismiss(id);});
        arena.append(button);buttons.set(id,button);
      }
      physics.sync(heads);
      if(!physics.running()){
        if(frame!==null)cancelFrame(frame);frame=prev=null;debt=0;
      }else if(reduced?.matches){
        if(frame!==null)cancelFrame(frame);frame=prev=null;debt=0;
        for(let i=0;i<735&&physics.running();i++)physics.step();
      } else if(frame===null)frame=request(update);
      draw();
    });
    return ()=>{off();if(frame!==null)cancelFrame(frame);resize?.disconnect();layer.remove();buttons.clear();};
  }
  const api={createPile,mountPile,createPhysics};
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.DugiPile=api;
})(globalThis);
