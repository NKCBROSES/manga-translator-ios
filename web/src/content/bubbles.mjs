// Find flat, light speech balloons at a fixed analysis resolution. Page margins
// and full-width gutters are removed before computing connected regions.
export function findBubbles({data,width,height},threshold=226) {
  const white=new Uint8Array(width*height);
  const queue=new Int32Array(white.length);
  const gutters=new Uint8Array(height);
  for(let y=0;y<height;y++) {
    let count=0;
    for(let x=0;x<width;x++) {
      const pixel=y*width+x, i=pixel*4;
      // Luminance instead of "all channels >= threshold": cream/off-white
      // balloon fills (e.g. #f3eadf) have a low blue channel but are clearly
      // light paper and must become real bubbles, not lettering rectangles.
      const lum=(data[i]*299+data[i+1]*587+data[i+2]*114)/1000;
      if(lum>=threshold) {white[pixel]=1;count++;}
    }
    // Only truly blank full-width rows are gutters. A lower threshold eats
    // rows crossing a white/cream balloon together with its thin outline.
    if(count>=width*.999) {white.fill(0,y*width,(y+1)*width);gutters[y]=1;}
  }
  for(let top=0;top<height;) {
    if(gutters[top]) {top++;continue;}
    let bottom=top+1;
    while(bottom<height && !gutters[bottom])bottom++;
    if(bottom-top>=width*.15)for(let x=0;x<width;x++) {
      let count=0;
      for(let y=top;y<bottom;y++)count+=white[y*width+x];
      if(count>=(bottom-top)*.999)for(let y=top;y<bottom;y++)white[y*width+x]=0;
    }
    top=bottom;
  }
  const candidates=[];
  for(let start=0;start<white.length;start++) {
    if(!white[start])continue;
    let left=width,right=0,top=height,bottom=0,head=0,end=1;
    white[start]=0;queue[0]=start;
    while(head<end) {
      const cell=queue[head++], x=cell%width, y=Math.floor(cell/width);
      left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);
      if(x>0 && white[cell-1]) {white[cell-1]=0;queue[end++]=cell-1;}
      if(x+1<width && white[cell+1]) {white[cell+1]=0;queue[end++]=cell+1;}
      if(y>0 && white[cell-width]) {white[cell-width]=0;queue[end++]=cell-width;}
      if(y+1<height && white[cell+width]) {white[cell+width]=0;queue[end++]=cell+width;}
    }
    const spanX=right-left+1,spanY=bottom-top+1;
    // Wide speech balloons (up to ~90% of the page width) are common in
    // manhua/manhwa, and balloons cut by the top/bottom panel edge are normal
    // in vertical scrolling. The old margin and 62% width cutoffs silently
    // skipped them, leaving their text to fallback masks that could leave
    // strokes behind. Blank page gutters are already removed above, and the
    // size/aspect/paper checks below reject full-page white regions.
    if (spanX<width*.035 || spanY<width*.018 ||
        spanX>width*.9 || spanY>height*.65 || spanX/spanY>(height<width*.35?16:9) || end/(spanX*spanY)<.43 || end<110) continue;
    const mins=new Int32Array(spanY).fill(width),maxes=new Int32Array(spanY);
    for(let i=0;i<end;i++) {
      const x=queue[i]%width,y=Math.floor(queue[i]/width)-top;
      mins[y]=Math.min(mins[y],x);maxes[y]=Math.max(maxes[y],x);
    }
    const widths=mins.map((min,y)=>Math.max(0,maxes[y]-min));
    let split=0,best=.72;
    const half=Math.max(11,Math.round(width*.018));
    for(let y=half;y<spanY-half;y++) {
      const before=Math.max(...widths.slice(Math.max(0,y-32),y-2));
      const after=Math.max(...widths.slice(y+2,y+33));
      const neck=(widths[y-1]+widths[y]+widths[y+1])/3/Math.min(before,after);
      if(neck<best) {best=neck;split=y;}
    }
    function region(first,last) {
      const bands=[];
      const inset=Math.max(1,Math.round(width*.002));
      const step=Math.max(2,Math.ceil((last-first)/15));
      let ink=0,paper=0,total=0,paperR=0,paperG=0,paperB=0;
      for(let offset=first+inset;offset<last-inset-1;offset+=step) {
        const until=Math.min(offset+step,last-inset-1);
        let min=0,max=width;
        for(let y=offset;y<=until;y++) {min=Math.max(min,mins[y]);max=Math.min(max,maxes[y]);}
        min+=inset;max-=inset;
        if(max-min<Math.max(5,spanX*.23))continue;
        for(let y=offset;y<until;y++)for(let x=min;x<max;x++) {
          const i=((y+top)*width+x)*4;
          const lo=Math.min(data[i],data[i+1],data[i+2]),hi=Math.max(data[i],data[i+1],data[i+2]);
          total++;
          if((lo>=205 && hi-lo<46) || lo>=224) {paper++;paperR+=data[i];paperG+=data[i+1];paperB+=data[i+2];}
          if(lo<170 && (hi-lo<48 || hi<225))ink++;
        }
        bands.push([offset+top,until+top,min,max]);
      }
      if(bands.length<2 || paper<total*.65 || ink<Math.max(6,total*.009) || ink>total*.33)return null;
      const bg='#'+[paperR,paperG,paperB].map(sum=>Math.round(sum/paper).toString(16).padStart(2,'0')).join('');
      const edge=(y,x)=>[x/width,y/height];
      const lhs=bands.flatMap(([y1,y2,x])=>[edge(y1,x),edge(y2,x)]);
      const rhs=bands.flatMap(([y1,y2,,x])=>[edge(y1,x),edge(y2,x)]).reverse();
      const cropLeft=Math.min(...mins.slice(first,last)),cropRight=Math.max(...maxes.slice(first,last));
      const item={left:cropLeft,right:cropRight,top:top+first,bottom:top+last-1,polygon:[...lhs,...rhs],background:bg};
      return safeToMask({data,width,height},item,true) ? item : null;
    }
    const parts=split ? [region(0,split),region(split+1,spanY)] : [];
    if(parts.length && parts.every(Boolean))candidates.push(...parts);
    else {
      const whole=region(0,spanY);
      if(whole)candidates.push(whole);
    }
  }
  return candidates.sort((a,b)=>a.top-b.top || a.left-b.left).slice(0,80);
}

// Large free-standing lettering often sits in white gutters between illustrated panels.
export function findPaperTitles({data,width,height}) {
  const shade=(x,y)=>{const i=(y*width+x)*4;return Math.min(data[i],data[i+1],data[i+2]);};
  const lines=[];
  let band;
  function finish() {
    if(!band)return;
    const h=band.bottom-band.top+1,w=band.right-band.left+1;
    if(h>=4 && h<=width*.42 && w>=Math.max(width*.10,h*1.6) && band.divided>=h*.28)lines.push(band);
    band=null;
  }
  for(let y=0;y<height;y++) {
    let left=width,right=-1,segments=0,prev=false;
    for(let x=0;x<width;x++) {
      const dark=shade(x,y)<184;
      if(dark){if(!prev)segments++;if(left===width)left=x;right=x;}
      prev=dark;
    }
    if(left<2 || right>=width-2 || right-left<2){finish();continue;}
    if(!band)band={top:y,bottom:y,left,right,divided:0};
    band.bottom=y;band.left=Math.min(band.left,left);band.right=Math.max(band.right,right);
    if(segments>=3)band.divided++;
  }
  finish();
  const blocks=[];
  for(const line of lines) {
    const last=blocks.at(-1),h=line.bottom-line.top+1;
    if(last && line.top-last.bottom<Math.min(h,last.lineHeight)*.65 &&
        Math.max(last.lineHeight,h)<Math.min(last.lineHeight,h)*1.8 &&
        Math.min(last.right,line.right)-Math.max(last.left,line.left)>(line.right-line.left)*.4) {
      last.bottom=line.bottom;last.left=Math.min(line.left,last.left);last.right=Math.max(line.right,last.right);
    } else blocks.push({...line,lineHeight:h});
  }
  const out=[];
  for(const block of blocks) {
    const pad=Math.max(3,Math.ceil(block.lineHeight*.32));
    const left=Math.max(0,block.left-pad),right=Math.min(width-1,block.right+pad);
    const top=Math.max(0,block.top-pad),bottom=Math.min(height-1,block.bottom+pad);
    // Require a clean paper border, including corners, before replacing an area.
    let dirty=0,total=0;
    for(let y=top;y<=bottom;y++)for(let x=left;x<=right;x++){
      if(x>left+1 && x<right-1 && y>top+1 && y<bottom-1)continue;
      total++;if(shade(x,y)<243)dirty++;
    }
    if(dirty>total*.015)continue;
    const palette=[];
    for(const [from,to] of [[.12,.35],[.66,.88]]) {
      const histogram=new Map();
      for(let y=block.top+Math.floor((block.bottom-block.top)*from);y<=block.top+(block.bottom-block.top)*to;y++)
        for(let x=block.left;x<=block.right;x++) {
          if(shade(x,y)>=192)continue;
          const i=(y*width+x)*4,r=data[i],g=data[i+1],b=data[i+2];
          const key=((r>>4)<<8)|((g>>4)<<4)|(b>>4);
          const bin=histogram.get(key)??[0,0,0,0];
          bin[0]++;bin[1]+=r;bin[2]+=g;bin[3]+=b;histogram.set(key,bin);
        }
      const bin=[...histogram.values()].sort((a,b)=>b[0]-a[0])[0];
      palette.push(bin?'#'+bin.slice(1).map(v=>Math.round(v/bin[0]).toString(16).padStart(2,'0')).join(''):'#281518');
    }
    const x1=left/width,x2=(right+1)/width,y1=top/height,y2=(bottom+1)/height;
    out.push({left,right,top,bottom,polygon:[[x1,y1],[x2,y1],[x2,y2],[x1,y2]],background:'#ffffff',
      flatTitle:true,palette,lineHeight:block.lineHeight || (block.bottom-block.top+1),
      ink:{center:[(x1+x2)/2,(y1+y2)/2],height:(block.bottom-block.top+1)/height,color:palette[0]}});
  }
  return out;
}

export function pointInPolygon(poly,x,y) {
  let result=false;
  for(let i=0,j=poly.length-1;i<poly.length;j=i++) {
    const [a,b]=poly[i], [c,d]=poly[j];
    if((b>y)!==(d>y) && x<(c-a)*(y-b)/(d-b)+a) result=!result;
  }
  return result;
}

function rowCrossings(polygon,y) {
  const crossings=[];
  for(let i=0,j=polygon.length-1;i<polygon.length;j=i++){
    const [a,b]=polygon[i],[c,d]=polygon[j];
    if((b>y)!==(d>y))crossings.push((c-a)*(y-b)/(d-b)+a);
  }
  return crossings.sort((a,b)=>a-b);
}

export function safeToMask({data,width,height},item,allowColor=false) {
  const polygon=item.polygon;
  const [red,green,blue]=item.background.slice(1).match(/../g).map(hex=>parseInt(hex,16));
  const left=Math.max(0,Math.floor(Math.min(...polygon.map(point=>point[0]))*width));
  const right=Math.min(width,Math.ceil(Math.max(...polygon.map(point=>point[0]))*width));
  const top=Math.max(0,Math.floor(Math.min(...polygon.map(point=>point[1]))*height));
  const bottom=Math.min(height,Math.ceil(Math.max(...polygon.map(point=>point[1]))*height));
  const step=Math.max(1,Math.floor(Math.min(right-left,bottom-top)/55));
  let samples=0,paper=0,ink=0,colored=0;
  for(let y=top;y<bottom;y+=step) {
    const crossings=rowCrossings(polygon,(y+.5)/height);
    let edge=0;
    for(let x=left;x<right;x+=step) {
    while(edge<crossings.length && crossings[edge]<=(x+.5)/width)edge++;
    if(!(edge%2))continue;
    const i=(y*width+x)*4;
    const r=data[i],g=data[i+1],b=data[i+2];
    const diff=Math.max(Math.abs(red-r),Math.abs(green-g),Math.abs(blue-b));
    samples++;
    if(diff<=30)paper++;
    if(diff>=55) {
      if(Math.max(r,g,b)-Math.min(r,g,b)>55)colored++;
      else ink++;
    }
    }
  }
  const colorSafe=allowColor && Math.min(red,green,blue)>=204;
  return samples>=18 && paper/samples>=.74 &&
    ink+(colorSafe?colored:0)>=Math.max(3,samples*.005) &&
    colored/samples<=(colorSafe ? .19 : .022);
}

// Erase lettering enclosed by light paper. Drawing these narrow runs keeps
// pixels on the balloon outline and outside the balloon transparent.
export function enclosedInk({data,width,height},bubble) {
  const {left,right,top,bottom}=bubble;
  const span=right-left+1,rows=bottom-top+1;
  const region=new Uint8Array(span*rows),queue=new Int32Array(region.length);
  // Lettering is whatever contrasts with the real bubble fill (cream/off-white
  // bubbles must not treat their own paper as ink).
  const bgMatch=/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(bubble.background||'');
  const bg=bgMatch?[parseInt(bgMatch[1],16),parseInt(bgMatch[2],16),parseInt(bgMatch[3],16)]:[255,255,255];
  const contrastAt=(i)=>Math.max(
    Math.abs(data[i]-bg[0]),Math.abs(data[i+1]-bg[1]),Math.abs(data[i+2]-bg[2])
  );
  const isInk=(x,y)=>{
    const i=(y*width+x)*4;
    return contrastAt(i)>=42;
  };
  for(let y=0;y<rows;y++) {
    const crossings=bubble.polygon?rowCrossings(bubble.polygon,(top+y+.5)/height):null;
    let edge=0;
    for(let x=0;x<span;x++) {
      if(!isInk(left+x,top+y))continue;
      while(crossings && edge<crossings.length && crossings[edge]<=(left+x+.5)/width)edge++;
      region[y*span+x]=!crossings || edge%2 ? 1 : 4;
    }
  }
  const runs=[];
  const slopes=[];
  let inkTop=bottom,inkBottom=top;
  let xsum=0,ysum=0,count=0,colorCount=0,red=0,green=0,blue=0;
  let coreCount=0,coreR=0,coreG=0,coreB=0;
  for(let start=0;start<region.length;start++) {
    if(region[start]!==1)continue;
    let head=0,end=1,touchesEdge=false,inkCount=0;
    queue[0]=start;region[start]=2;
    while(head<end) {
      const cell=queue[head++],x=cell%span,y=Math.floor(cell/span);
      const i=((top+y)*width+left+x)*4;
      if(contrastAt(i)>110)inkCount++;
      if(x===0||y===0||x===span-1||y===rows-1)touchesEdge=true;
      for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++) {
        const nextX=x+dx,nextY=y+dy;
        if(nextX<0||nextY<0||nextX>=span||nextY>=rows)continue;
        const next=nextY*span+nextX;
        if(region[next]===4)touchesEdge=true;
        if(region[next]!==1)continue;
        region[next]=2;queue[end++]=next;
      }
    }
    if(touchesEdge || !inkCount || end>region.length*.16)continue;
    let minX=span,maxX=0,minY=rows,maxY=0,sumX=0,sumY=0,sumXY=0,sumYY=0;
    for(let index=0;index<end;index++) {
      const cell=queue[index],x=left+cell%span,y=top+Math.floor(cell/span);
      const i=(y*width+x)*4,r=data[i],g=data[i+1],b=data[i+2];
      region[cell]=3;
      const d=contrastAt(i),lo=Math.min(r,g,b);
      if(d<70)continue;
      xsum+=x;ysum+=y;count++;
      const dx=x-left,dy=y-top;
      minX=Math.min(minX,dx);maxX=Math.max(maxX,dx);
      minY=Math.min(minY,dy);maxY=Math.max(maxY,dy);
      sumX+=dx;sumY+=dy;sumXY+=dx*dy;sumYY+=dy*dy;
      if(d>150){coreR+=r;coreG+=g;coreB+=b;coreCount++;}
      if(Math.max(r,g,b)-lo>35 && (r*299+g*587+b*114)/1000<145){red+=r;green+=g;blue+=b;colorCount++;}
    }
    inkTop=Math.min(inkTop,top+minY);inkBottom=Math.max(inkBottom,top+maxY);
    const glyphHeight=maxY-minY+1,glyphWidth=maxX-minX+1;
    if(glyphHeight>=6 && glyphWidth>=3 && glyphWidth<glyphHeight*2.1) {
      const variance=sumYY-sumY*sumY/inkCount;
      if(variance>0)slopes.push((sumXY-sumX*sumY/inkCount)/variance);
    }
  }
  for(let y=0;y<rows;y++) {
    let start=-1;
    for(let x=0;x<=span;x++) {
      if(x<span && region[y*span+x]===3) {
        if(start===-1)start=x;
      } else if(start!==-1) {
        runs.push([(left+start)/width,(top+y)/height,(left+x)/width,(top+y+1)/height]);start=-1;
      }
    }
  }
  if(count<4)return null;
  slopes.sort((a,b)=>a-b);
  const result={runs,center:[xsum/count/width,ysum/count/height],
    height:(inkBottom-inkTop+1)/height,slanted:slopes.length>=3 && slopes[Math.floor(slopes.length/2)]<-.18};
  if(colorCount>=count*.5)result.color='#'+[red,green,blue].map(sum=>Math.round(sum/colorCount).toString(16).padStart(2,'0')).join('');
  else if(coreCount>=Math.max(4,count*.25))result.color='#'+[coreR,coreG,coreB].map(sum=>Math.round(sum/coreCount).toString(16).padStart(2,'0')).join('');
  return result;
}
