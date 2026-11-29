(function(root){
  const clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x));
  const mix=(a,b,t)=>a+(b-a)*t;
  const smooth=t=>{t=clamp(t);return t*t*(3-2*t)};
  const ease=t=>1-(1-clamp(t))**3;
  const config=Object.freeze({snap:22, sidePull:28, topPull:35, topStretch:25, topBounceMs:190, topUnwindMs:490, sideRestoreMs:310, dockMs:310});
  function edgeAt(x,y,w,h,inset={}) {
    const top=inset.top??0, bottom=h-(inset.bottom??0), left=inset.left??0, right=w-(inset.right??0);
    return Object.entries({top:Math.abs(y-top),left:Math.abs(x-left),right:Math.abs(right-x),bottom:Math.abs(bottom-y)})
      .sort((a,b)=>a[1]-b[1]).find(v=>v[1]<=config.snap)?.[0]??null;
  }
  function release(side,distance,velocity=0){
    const min=side==='top'?config.topPull:config.sidePull;
    if(distance>=min||(distance>=14&&velocity>.55))return side==='top'?'top-release':'side-release';
    return 'reseat';
  }
  function paint(ctx,assets,o) {
    const {mode='idle',side='right',t=0,w,h,anchor,stretch=0,point,unit=1,inset={}}=o;
    const l=inset.left??0,r=w-(inset.right??0),u=inset.top??0,b=h-(inset.bottom??0);
    const S=unit;
    const ax=clamp(anchor??w*.53,l+100*S,r-100*S), ay=clamp(anchor??h*.52,u+90*S,b-90*S);
    const idlePos=point??{x:clamp(w*.7,l+90*S,r-90*S),y:clamp(h*.65,u+85*S,b-85*S)};
    function stamp(im,x,y,width,height){ctx.drawImage(im,x,y,width,height)}
    function idle(x,y,rot=0,opacity=1,im=assets.idle){
      ctx.save();ctx.translate(x,y);ctx.rotate(rot);ctx.globalAlpha*=opacity;
      stamp(im,-94*S,-101*S,188*S,188*S);ctx.restore();
    }
    function rope(path,width=4){
      for(const [col,d] of [['#8d6642',width],['#c09060',width*.70],['#d8ae7e',width*.38]]){
        ctx.beginPath();path();ctx.lineWidth=d*S;ctx.lineCap='round';ctx.lineJoin='round';ctx.strokeStyle=col;ctx.stroke();
      }
    }
    function wrapped(cx,cy,rot,wrapAlpha=1,unwind=0){
      ctx.save();ctx.translate(cx,cy);ctx.rotate(rot);ctx.scale(S,S);
      ctx.save();ctx.globalAlpha*=wrapAlpha;
      ctx.beginPath();ctx.rect(-70,-78,140,110*(1-unwind));ctx.clip();
      stamp(assets.wrap,-38,-78,76,86);ctx.restore();
      ctx.save();ctx.rotate(Math.PI);
      stamp(assets.head,-41.859375,-71.2578125,84.453125,90.328125);ctx.restore();
      ctx.restore();
    }
    if(mode==='idle'){idle(idlePos.x,idlePos.y);return}
    if(mode==='top'||mode==='top-release'||(mode==='dock'&&side==='top')){
      const hang=Math.PI/2, ySeat=u+49*S, yIdle=Math.min(b-90*S,u+216*S);
      const offset=clamp(stretch,0,config.topStretch)*S;
      const dangle=(stretch>0?0:1.35*Math.sin(t/420))*Math.PI/180;
      let cx=ax,cy=ySeat+offset,angle=hang+dangle,open=0;
      if(mode==='top-release'){
        const K=config.topBounceMs;
        if(t<K){
          const v=clamp(t/K);
          cy=ySeat+S*(mix(clamp(stretch,0,config.topStretch),0,ease(v))-6*Math.sin(Math.PI*clamp((v-.19)/.81)));
          angle=hang;
        }else{
          open=clamp((t-K)/config.topUnwindMs);
          const e=smooth(open);
          cy=mix(ySeat,yIdle,e);angle=mix(hang,Math.PI,e);
        }
      }
      if(mode==='dock'){
        const k=smooth(t/config.dockMs);
        if(k<.80)idle(mix(idlePos.x,ax,k),mix(idlePos.y,ySeat+37*S,k),-.45*k,1-smooth((k-.43)/.37));
        ctx.save();ctx.globalAlpha*=smooth((k-.38)/.42);
      }
      if(open<.94){
        for(const [i,[upperX,bodyY]] of [[8,-8],[54,-55]].entries()){
          const lx=-28,ly=bodyY;
          const tx=cx+(lx*Math.cos(angle)-ly*Math.sin(angle))*S;
          const ty=cy+(lx*Math.sin(angle)+ly*Math.cos(angle))*S;
          const a=ax+upperX*S;
          const fall=smooth((open-(i===0?.12:.24))/(i===0?.68:.67));
          ctx.save();ctx.globalAlpha*=1-smooth((fall-.71)/.29);
          const curl=fall*S, jitter=Math.sin(t/110)*.9*S*(stretch>0?0:1);
          const tx2=tx+(i===0?-1:1)*20*fall*S;
          rope(()=>{ctx.moveTo(a,u);ctx.bezierCurveTo(a+(i===0?-11:14)*curl,u+14*S,tx2+jitter,ty-15*S,tx2,ty)},3.5);
          if(fall>.035)rope(()=>{
            ctx.moveTo(tx2,ty);
            for(let n=1;n<=36;n++){
              const f=n/36,phase=f*12.7-t/45;
              ctx.lineTo(tx2+(i===0?-1:1)*f*54*curl+Math.sin(phase)*13*curl*Math.sin(Math.PI*f),ty+f*49*curl+Math.cos(phase)*9*curl*Math.sin(Math.PI*f));
            }
          },3);
          ctx.restore();
        }
      }
      if(open<.74){
        if(open>.23)idle(cx,cy,angle-Math.PI,smooth((open-.23)/.51),assets.body);
        wrapped(cx,cy,angle,1-smooth((open-.31)/.41),.85*smooth(open));
      }else idle(cx,cy,angle-Math.PI);
      if(mode==='dock')ctx.restore();
      return;
    }

    const isBottom=side==='bottom', sign=side==='right'?-1:1, x=sign>0?l:r;
    const y=isBottom?b:ay;
    const held=clamp(stretch,0,19)*S;
    const v=mode==='side-release'?smooth(t/config.sideRestoreMs):0;
    const k=mode==='dock'?smooth(t/config.dockMs):1;
    const final=isBottom?{x:ax,y:b-106*S}:{x:x+sign*96*S,y:ay+37*S};
    ctx.save();ctx.beginPath();ctx.rect(l,u,r-l,b-u);ctx.clip();
    if(isBottom){
      // The bottom pose is one connected A2 layer with the clip below the real paws.
      const yy=b-52*S-held;
      const bx=mode==='dock'?mix(idlePos.x,ax,k):ax;
      const by=mode==='dock'?mix(idlePos.y,yy,k):mix(yy,final.y,v);
      idle(bx,by);
    }else{
      const visibility=mode==='dock'?smooth((k-.34)/.32):1-smooth((v-.48)/.49);
      if(mode==='dock'){
        idle(mix(idlePos.x,x+sign*44*S,k),mix(idlePos.y,y+26*S,k),sign*.08*k,1-visibility);
      }
      if(mode==='side-release'&&v>.48){
        idle(mix(x+sign*(84*S+held*.2),final.x,smooth((v-.48)/.52)),mix(y+28*S,final.y,v),sign*.07*(1-v),1-visibility);
      }
      ctx.save();
      ctx.globalAlpha*=visibility;
      const edgeX=mode==='dock'?x+sign*34*S*(1-k):x;
      const pulled=mode==='side-release'?mix(held,43*S,v):held;
      ctx.translate(edgeX+sign*pulled,y);
      ctx.scale(-sign*S,S);
      ctx.rotate(-.09*v);
      // The two paws sit on screen just inside the work-area boundary.
      // Below the paws the body leans back into the hidden side of that same boundary.
      const tuck=4.3*(1-v), kneeLine=54;
      ctx.save();ctx.beginPath();ctx.rect(-160,-120,320,kneeLine+120);ctx.clip();
      stamp(assets.peek,-92,-59,95,148);ctx.restore();
      ctx.save();ctx.beginPath();ctx.rect(-160,kneeLine,320,120);ctx.clip();
      ctx.transform(1,0,tuck,1,-tuck*kneeLine,0);
      stamp(assets.peek,-92,-59,95,148);ctx.restore();
      ctx.restore();
    }
    ctx.restore();
  }
  const out={config,edgeAt,release,paint};
  if(typeof module!=='undefined')module.exports=out;
  else root.DugiEdge=out;
})(globalThis);
