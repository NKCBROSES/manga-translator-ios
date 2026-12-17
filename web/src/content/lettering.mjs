export function letteringBlocks({data,width:w,height:h}) {
  const lum=new Uint8Array(w*h),queue=new Int32Array(w*h),blocks=[];
  for(let i=0;i<lum.length;i++)lum[i]=(data[i*4]+2*data[i*4+1]+data[i*4+2])>>2;
  for(const light of [false,true]){
    const mask=lum.map(v=>light?v>192:v<137),letters=[];
    for(let i=0;i<mask.length;i++){
      if(!mask[i])continue;
      let l=w,r=0,t=Math.floor(i/w),b=t,n=1;
      queue[0]=i;mask[i]=0;
      for(let j=0;j<n;j++){
        const a=queue[j],x=a%w,y=Math.floor(a/w);
        l=Math.min(l,x);r=Math.max(r,x);b=Math.max(b,y);
        if(x&&mask[a-1]){mask[a-1]=0;queue[n++]=a-1}
        if(x<w-1&&mask[a+1]){mask[a+1]=0;queue[n++]=a+1}
        if(mask[a-w]){mask[a-w]=0;queue[n++]=a-w}
        if(mask[a+w]){mask[a+w]=0;queue[n++]=a+w}
      }
      const H=b-t+1,W=r-l+1;
      if(H<Math.max(6,w*.012)||H>w*.15||W<H*.1||W>H*2.7||n<W*H*.12||n<10)continue;
      letters.push({l,r,t,b,H,n:1});
    }
    const rows=[];
    for(const c of letters.sort((a,b)=>a.l-b.l)){
      const row=rows.findLast(o=>c.l-o.r<o.H*1.05&&c.l>=o.r-o.H*.38&&Math.abs(c.t-o.t)<o.H*.34&&Math.abs(c.b-o.b)<o.H*.34);
      if(!row){rows.push(c);continue}
      row.r=Math.max(row.r,c.r);row.t=Math.min(row.t,c.t);row.b=Math.max(row.b,c.b);row.n++;
    }
    const groups=[];
    for(const a of rows.sort((a,b)=>a.t-b.t)){
      if(a.n<3||a.r-a.l<a.H*1.35)continue;
      const group=groups.findLast(g=>{const p=g.at(-1);return a.t>=p.b-p.H*.12&&a.t-p.b<p.H*.91&&Math.abs(a.H-p.H)<p.H*.48&&Math.abs(a.l+a.r-p.l-p.r)<Math.max(w*.18,p.H*4)});
      if(group)group.push(a);else groups.push([a]);
    }
    for(const rows of groups){
      const n=rows.reduce((s,a)=>s+a.n,0);
      if(n<6||rows.length===1&&n<7)continue;
      const l=Math.min(...rows.map(a=>a.l)),r=Math.max(...rows.map(a=>a.r)),t=rows[0].t,b=rows.at(-1).b;
      const pad=Math.ceil(rows[0].H*.16),left=Math.max(0,l-pad),right=Math.min(w-1,r+pad),top=Math.max(0,t-pad),bottom=Math.min(h-1,b+pad);
      const x=left/w,y=top/h,X=(right+1)/w,Y=(bottom+1)/h;
      blocks.push({left,right,top,bottom,letters:n,light,polygon:[[x,y],[X,y],[X,Y],[x,Y]],background:light?'#241e1b':'#ffffff',
        ink:{center:[(x+X)/2,(y+Y)/2],height:Y-y,runs:rows.map(a=>[(a.l-pad)/w,(a.t-pad)/h,(a.r+pad+1)/w,(a.b+pad+1)/h])}});
    }
  }
  // A black outline may split a line into several overlapping groups.
  for(let i=0;i<blocks.length;i++)for(let j=i+1;j<blocks.length;j++){
    const a=blocks[i],b=blocks[j];
    if(a.light!==b.light||Math.min(a.right,b.right)<Math.max(a.left,b.left)||
      Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)<.46*Math.min(a.bottom-a.top,b.bottom-b.top))continue;
    a.left=Math.min(a.left,b.left);a.right=Math.max(a.right,b.right);
    a.top=Math.min(a.top,b.top);a.bottom=Math.max(a.bottom,b.bottom);
    const x=a.left/w,X=(a.right+1)/w,y=a.top/h,Y=(a.bottom+1)/h;
    a.polygon=[[x,y],[X,y],[X,Y],[x,Y]];
    a.ink={center:[(x+X)/2,(y+Y)/2],height:Y-y,runs:[[x,y,X,Y]]};
    a.letters+=b.letters;
    blocks.splice(j--,1);
  }
  return blocks.sort((a,b)=>a.top-b.top);
}
