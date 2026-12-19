import sharp from 'sharp';
import { createHash } from 'node:crypto';

const limit = 4_000_000;
const complex = '颜色或轮廓过于复杂。请使用平面 LOGO 原图，避免照片、渐变和压缩噪点。';
const hex = c => '#' + c.map(v => v.toString(16).padStart(2,'0')).join('').toUpperCase();
const distance = (a,b) => (a[0]-b[0])**2 + (a[1]-b[1])**2 + (a[2]-b[2])**2;

// Sample flat interiors. Mixed edge pixels carry coverage, not new printing inks.
function palette(pixels, width, lossy) {
  const counts = new Map(), lines = new Map();
  let opaque = 0, clear = 0, soft = 0;
  for (let p=0;p<pixels.length;p+=4) {
    const a=pixels[p+3];
    if (a<16) { clear++; continue; }
    if (a<250) { soft++; continue; }
    opaque++;
    const key=pixels.readUIntBE(p,3);
    const same = d => p+d>=0 && p+d<pixels.length && pixels[p+d+3]>=250 && pixels.readUIntBE(p+d,3)===key;
    const flatX=p/4%width>0 && p/4%width<width-1 && same(-4) && same(4);
    const flatY=same(-4*width) && same(4*width);
    if (!lossy && !(flatX && flatY)) {
      const isolatedLine = flatX && same(-8) && same(8) && same(-12) && same(12) ||
        flatY && same(-8*width) && same(8*width) && same(-12*width) && same(12*width);
      if (isolatedLine) lines.set(key,(lines.get(key)||0)+1);
      continue;
    }
    counts.set(key,(counts.get(key)||0)+1);
    if (counts.size>60000) throw Error(complex);
  }
  if (opaque<4) throw Error('没有足够的实色像素，请换用更清晰的 LOGO。');
  if (soft>Math.max(60,(opaque+clear)*.18)) throw Error('暂不支持大面积半透明，请提供实色 LOGO。');
  const colors=[];
  for (const [key,n] of [...counts].sort((a,b)=>b[1]-a[1])) {
    if (n<(lossy?Math.max(8,opaque*.00018):2)) break;
    const c=[key>>16,key>>8&255,key&255];
    if (colors.some(v=>distance(v,c)<(lossy?1600:4))) continue;
    colors.push(c);
    if (colors.length>12) throw Error(complex);
  }
  if (colors.length<2 && !lossy && !clear && !soft) {
    const line=[...lines].filter(([k,n])=>n>=2 && !counts.has(k)).sort((a,b)=>b[1]-a[1])[0];
    if(line) colors.push([line[0]>>16,line[0]>>8&255,line[0]&255]);
  }
  if (!colors.length) throw Error(complex);
  return {colors,transparent:!!(clear || soft)};
}

function separate(pixels, colors) {
  const size=pixels.length/4, first=new Uint8Array(size), second=new Uint8Array(size), amount=new Uint8Array(size);
  let bad=0, visible=0;
  for(let i=0;i<size;i++) {
    const p=i*4;
    if(!pixels[p+3]) continue;
    visible++;
    const rgb=[pixels[p],pixels[p+1],pixels[p+2]];
    let j=0, min=Infinity;
    for(let k=0;k<colors.length;k++) {
      const d=distance(rgb,colors[k]);
      if(d<min) { min=d; j=k; }
    }
    first[i]=second[i]=j;
    if(!min) continue;
    let residual=min;
    for(let m=0;m<colors.length;m++) for(let k=m+1;k<colors.length;k++) {
      const a=colors[m];
      const b=colors[k];
      const t=Math.min(1,((rgb[0]-a[0])*(b[0]-a[0])+(rgb[1]-a[1])*(b[1]-a[1])+(rgb[2]-a[2])*(b[2]-a[2]))/distance(a,b));
      if(t<=0) continue;
      const err=(rgb[0]-a[0]-(b[0]-a[0])*t)**2+(rgb[1]-a[1]-(b[1]-a[1])*t)**2+(rgb[2]-a[2]-(b[2]-a[2])*t)**2;
      if(err<residual) { residual=err; first[i]=m; second[i]=k; amount[i]=Math.round(t*255); }
    }
    if(residual>24**2 && pixels[p+3]>127) bad++;
  }
  if(bad>visible*.045) throw Error(complex);
  return {first,second,amount};
}

const round = n => Math.round(n*100)/100;
// Fit only closed, nearly circular boundaries within a subpixel tolerance.
// Keeping their common shape avoids little gaps between two sides of a hairline ring.
function circularPath(points) {
  if (points.length<80) return;
  let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity;
  for (const [x,y] of points) {
    left=Math.min(left,x); right=Math.max(right,x); top=Math.min(top,y); bottom=Math.max(bottom,y);
  }
  const cx=(left+right)/2,cy=(top+bottom)/2;
  if(Math.abs((right-left)-(bottom-top))>.6)return;
  const radii=points.map(([x,y])=>Math.hypot(x-cx,y-cy));
  const r=radii.reduce((s,n)=>s+n,0)/points.length;
  if(r<10 || Math.max(...radii)-Math.min(...radii)>.82 || Math.abs(points.length-8*r)>9)return;
  const segments=12, step=2*Math.PI/segments, t=4/3*Math.tan(step/4)*r;
  const path=[['M',round(cx+r),round(cy)]];
  for(let i=0;i<segments;i++) {
    const a=i*step,b=a+step,x=cx+r*Math.cos(b),y=cy+r*Math.sin(b);
    path.push(['C',round(cx+r*Math.cos(a)-t*Math.sin(a)),round(cy+r*Math.sin(a)+t*Math.cos(a)),
      round(x+t*Math.sin(b)),round(y-t*Math.cos(b)),round(x),round(y)]);
  }
  return [...path,['Z']];
}

function simplify(points) {
  const circle=points.length>600 && circularPath(points);
  if(circle) return circle;
  let far=0, radius=0;
  const [x,y]=points[0];
  for(let i=1;i<points.length;i++) {
    const r=(points[i][0]-x)**2+(points[i][1]-y)**2;
    if(r>radius) {far=i;radius=r;}
  }
  points.push(points[0]);
  const stack=[[0,far],[far,points.length-1]], keep=new Uint8Array(points.length);
  keep[0]=keep[far]=1;
  while(stack.length) {
    const [l,r]=stack.pop(), [ax,ay]=points[l], dx=points[r][0]-ax, dy=points[r][1]-ay;
    let threshold=.24**2, mid;
    for(let i=l+1;i<r;i++) {
      const u=points[i][0]-ax,v=points[i][1]-ay;
      const t=Math.max(0,Math.min(1,(u*dx+v*dy)/(dx*dx+dy*dy||1)));
      const d=(u-t*dx)**2+(v-t*dy)**2;
      if(d>threshold){threshold=d;mid=i;}
    }
    if(mid!==undefined){keep[mid]=1;stack.push([l,mid],[mid,r]);}
  }
  let pts=points.filter((_,i)=>keep[i]);
  if(pts.length<3) pts=points.slice(0,-1);
  // Smooth gentle bends only. At corners and narrow counterforms retain straight segments.
  const unit=(a,b)=>{
    const x=b[0]-a[0],y=b[1]-a[1],len=Math.hypot(x,y)||1;
    return [x/len,y/len];
  };
  const tangents=pts.map((b,i)=>{
    const a=pts[(i+pts.length-1)%pts.length], c=pts[(i+1)%pts.length];
    const u=unit(a,b),v=unit(b,c);
    return u[0]*v[0]+u[1]*v[1]>.87 ? unit([0,0],[u[0]+v[0],u[1]+v[1]]) : null;
  });
  const path=[['M',...pts[0].map(round)]];
  for(let i=0;i<pts.length;i++) {
    const j=(i+1)%pts.length,a=pts[i],b=pts[j],u=tangents[i],v=tangents[j];
    const len=Math.hypot(b[0]-a[0],b[1]-a[1]);
    if(u && v && len<18 && len>1.2) {
      const t=len/3;
      path.push(['C',round(a[0]+u[0]*t),round(a[1]+u[1]*t),round(b[0]-v[0]*t),round(b[1]-v[1]*t),...b.map(round)]);
    } else if(j) path.push(['L',...b.map(round)]);
  }
  path.push(['Z']);
  return path;
}

class ContourLimit extends Error {}

// March on pixel centres. Edge IDs are shared by adjacent cells; even-odd fill keeps holes open.
function contours(mask,w,h) {
  const links=new Map();
  function connect(a,b) {
    for(const [i,j] of [[a,b],[b,a]]) {
      if(!links.has(i)) links.set(i,[]);
      links.get(i).push(j);
    }
    if(links.size>85000) throw new ContourLimit(complex);
  }
  for(let y=0;y<h-1;y++) for(let x=0;x<w-1;x++){
    const i=y*w+x, a=mask[i]>127,b=mask[i+1]>127,c=mask[i+w+1]>127,d=mask[i+w]>127;
    if(a===b && b===c && c===d) continue;
    const top=i*2,right=top+3,bottom=top+w*2,left=top+1;
    if(a===c && b===d) {
      if(!a) {connect(left,top);connect(right,bottom);}
      else {connect(top,right);connect(bottom,left);}
    } else {
      const edges=[];
      if(a!==b)edges.push(top);
      if(b!==c)edges.push(right);
      if(c!==d)edges.push(bottom);
      if(d!==a)edges.push(left);
      connect(edges[0],edges[1]);
    }
  }
  const commands=[];
  for(const start of links.keys()){
    let key=start,prev=-1;
    const points=[];
    do{
      const i=key>>1,vertical=key&1;
      const t=(127.5-mask[i])/(mask[i+(vertical?w:1)]-mask[i]);
      points.push([i%w-.5+(vertical?0:t),Math.floor(i/w)-.5+(vertical?t:0)]);
      const neighbors=links.get(key);
      links.delete(key);
      [prev,key]=[key,neighbors[0]===prev?neighbors[1]:neighbors[0]];
    }while(key!==start);
    if(points.length>20000) throw Error(complex);
    commands.push(...simplify(points));
  }
  return commands;
}

// A compressed line drawing on plain paper can have thousands of edge shades.
// Estimate one solid ink per connected mark, keeping the white space between marks.
function lineArt(pixels,width,height,paper) {
  const size=width*height, shade=new Uint8Array(size), owners=new Uint16Array(size);
  const queue=new Uint32Array(size), marks=[];
  let uniform=0;
  for(let i=0;i<size;i++) {
    const p=i*4, d=Math.hypot(pixels[p]-paper[0],pixels[p+1]-paper[1],pixels[p+2]-paper[2]);
    if (d<18)uniform++;
    if (d>50)shade[i]=Math.min(255,Math.round(d/Math.sqrt(3)));
  }
  if(uniform<size*.58)throw Error(complex);
  const hist=new Uint32Array(256);
  for(let i=0;i<size;i++){
    if(!shade[i]||owners[i])continue;
    if(marks.length>=6000) throw Error(complex);
    hist.fill(0);
    let n=1;
    queue[0]=i;owners[i]=marks.length+1;
    for(let j=0;j<n;j++){
      const q=queue[j];
      hist[shade[q]]++;
      for(const k of [q-width,q+width,q%width?q-1:-1,(q+1)%width?q+1:-1]){
        if(shade[k]&&!owners[k]){queue[n++]=k;owners[k]=owners[i];}
      }
    }
    // Use the strongest 40% of each mark so the ink is not diluted by its edge.
    let lo=255, mass=hist[255];
    while(mass<n*.4)mass+=hist[--lo];
    const color=[0,0,0];
    for(let j=0;j<n;j++){
      const q=queue[j];
      if(shade[q]>=lo)for(let c=0;c<3;c++)color[c]+=pixels[q*4+c];
    }
    marks.push({color:color.map(v=>Math.round(v/mass)),n});
  }
  const colors=[paper], weights=[0];
  function nearest(color){
    let best=0;
    for(let j=1;j<colors.length;j++) if(distance(colors[j],color)<distance(colors[best],color)) best=j;
    return best;
  }
  for(const {n,color} of [...marks].sort((a,b)=>b.n-a.n)){
    if(n<100) break;
    let k=nearest(color);
    if(distance(colors[k],color)>28**2) {
      if(colors.length>=12) throw Error(complex);
      k=colors.length;
      colors.push(color);
      weights.push(0);
    }
    if(k) {
      colors[k]=colors[k].map((v,c)=>(v*weights[k]+color[c]*n)/(weights[k]+n));
      weights[k]+=n;
    }
  }
  for(let k=1;k<colors.length;k++)colors[k]=colors[k].map(Math.round);
  for(const mark of marks)mark.ink=nearest(mark.color);
  const second=new Uint8Array(size),amount=new Uint8Array(size);
  let bad=0;
  for(let i=0;i<size;i++){
    if(!owners[i])continue;
    let k=marks[owners[i]-1].ink;
    if(!k) continue;
    // A thin, pale stroke can touch a much darker mark. Check the neighbouring
    // core before treating its pixels as a faded edge of that mark.
    const cut=.7*Math.sqrt(distance(colors[k],paper)/3);
    if(shade[i]<cut){
      let far=i;
      for (let dy=-2;dy<=2;dy++) for(let dx=-2;dx<=2;dx++) {
        if(i%width+dx<0 || i%width+dx>=width) continue;
        const p=i+dy*width+dx;
        if (owners[p]===owners[i] && shade[p]>shade[far]) far=p;
      }
      if(shade[far]<cut){
        const color=[pixels[4*far],pixels[4*far+1],pixels[4*far+2]];
        k=nearest(color)||k;
      }
    }
    const ink=colors[k];
    second[i]=k;
    const den=distance(ink,paper);
    let t=0;
    for(let c=0;c<3;c++)t+=(pixels[4*i+c]-paper[c])*(ink[c]-paper[c]);
    t=Math.min(1,Math.max(0,t/den));
    amount[i]=Math.round(255*t);
    if(ink.some((v,c)=>Math.abs(pixels[4*i+c]-paper[c]-(v-paper[c])*t)>36))bad++;
  }
  if(bad>size*.025)throw Error(complex);
  return {first:new Uint8Array(size),second,amount,colors};
}

function trace(pixels,width,height,lossy) {
  const {colors,transparent}=palette(pixels,width,lossy);
  const parts=separate(pixels,colors);
  try {
    return traceLayers(pixels,width,height,colors,parts,transparent);
  } catch(error) {
    if(!lossy || transparent || !(error instanceof ContourLimit)) throw error;
    const marks=lineArt(pixels,width,height,colors[0]);
    return traceLayers(pixels,width,height,marks.colors,marks,false,true);
  }
}

function traceLayers(pixels,width,height,colors,{first,second,amount},transparent,independent=transparent) {
  const mask=new Uint8Array((width+2)*(height+2)),layers=[];
  // Inner edges between adjacent fills can have partial alpha in a rasterized logo.
  // Let the lower ink extend under the next ink, but never into empty background.
  const dominant=first.map((v,i)=>amount[i]>127?second[i]:v);
  let count=0;
  for(let k=0;k<colors.length;k++) {
    let commands;
    if(!k && !transparent) commands=[['M',0,0],['L',width,0],['L',width,height],['L',0,height],['Z']];
    else {
      for(let y=0,i=0;y<height;y++) for(let x=0;x<width;x++,i++) {
        const weight=independent ? (first[i]===k?255-amount[i]:0)+(second[i]===k?amount[i]:0)
          : (first[i]>=k?255-amount[i]:0)+(second[i]>=k?amount[i]:0);
        const p=(y+1)*(width+2)+1+x, alpha=pixels[4*i+3];
        mask[p]=Math.round(alpha*weight/255);
        if(independent && alpha>=160 && dominant[i]>k) {
          for(const j of [x?i-1:-1,x+1<width?i+1:-1,i-width,i+width]) {
            if(dominant[j]===k && pixels[4*j+3]>=160) {mask[p]=255;break;}
          }
        }
      }
      // Reconstruct a narrow ridge split across adjacent pixels.
      const stride=width+2, raw=mask.slice();
      for(let y=1;y<=height;y++)for(let x=1;x<=width;x++) {
        const p=y*stride+x,v=raw[p];
        if(v<65 || v>195) continue;
        for(const d of [1,stride]){
          const n=raw[p+d];
          if(n>=65 && n<=195 && v+n>200 && raw[p-d]<38 && raw[p+2*d]<38) {
            mask[p]=Math.max(mask[p],Math.min(255,Math.round(v*1.2)));
            mask[p+d]=Math.max(mask[p+d],Math.min(255,Math.round(n*1.2)));
          }
        }
      }
      commands=contours(mask,width+2,height+2);
    }
    count+=commands.length;
    if(count>24000) throw new ContourLimit(complex);
    if(commands.length)layers.push({ink:hex(colors[k]),commands});
  }
  if(!layers.length || (!transparent && layers.length===1)) throw Error('未分辨出图形和底色，请使用轮廓更清楚的原图。');
  return layers;
}

function renderSvg(width,height,layers) {
  const paths=layers.map(({ink,commands})=>'<path fill="'+ink+'" fill-rule="evenodd" d="'+commands.map(([op,...xy])=>op+xy.join(' ')).join('')+'"/>');
  return '<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="'+height+'" viewBox="0 0 '+width+' '+height+'">'+paths.join('')+'</svg>';
}

function printFile(width,height,layers,pdf) {
  const ops=pdf?{M:'m',L:'l',C:'c',Z:'h'}:{M:'moveto',L:'lineto',C:'curveto',Z:'closepath'};
  const lines=[];
  for(const {ink,commands} of layers) {
    const rgb=ink.slice(1).match(/../g).map(v=>(parseInt(v,16)/255).toFixed(7));
    lines.push(rgb.join(' ')+(pdf?' rg':' setrgbcolor'));
    for(const [op,...args] of commands) {
      const coords=args.map((v,i)=>i%2?round(height-v):v);
      lines.push([...coords,ops[op]].join(' '));
    }
    lines.push(pdf?'f*':'eofill');
  }
  const program=lines.join('\n')+'\n';
  if(!pdf)return '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 '+width+' '+height+'\n%%EndComments\nsave\n'+program+'restore\nshowpage\n%%EOF\n';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 '+width+' '+height+'] /Resources << >> /Contents 4 0 R >>',
    '<< /Length '+program.length+' >>\nstream\n'+program+'endstream'];
  let file='%PDF-1.4\n';
  const offsets=['0000000000 65535 f '];
  for(const [i,object] of objects.entries()) {
    offsets.push(String(file.length).padStart(10,'0')+' 00000 n ');
    file+=(i+1)+' 0 obj\n'+object+'\nendobj\n';
  }
  return file+'xref\n0 5\n'+offsets.join('\n')+'\ntrailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n'+file.length+'\n%%EOF\n';
}

export async function vectorize(source, inks, format) {
  const input=sharp(source,{limitInputPixels:limit});
  const meta=await input.metadata().catch(()=>{throw Error('无法读取图片，请选 400 万像素以内的平面 LOGO。');});
  if(!['png','jpeg','webp'].includes(meta.format) || meta.pages>1) throw Error('请选择单张 PNG、JPEG 或 WebP。');
  const {data,info:{width,height}}=await input.autoOrient().toColourspace('srgb').ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const layers=trace(data,width,height,meta.format!=='png');
  const original=layers.map(l=>l.ink);
  if(inks) {
    if(!Array.isArray(inks) || inks.length!==layers.length || inks.some(v=>typeof v!=='string'||!/^#[0-9a-f]{6}$/i.test(v))) throw Error('请核对颜色数量和色值。');
    layers.forEach((l,i)=>l.ink=inks[i].toUpperCase());
  }
  const svg=renderSvg(width,height,layers);
  const digest=createHash('sha256').update(svg).digest('hex');
  if(format){
    if(!['svg','eps','pdf'].includes(format))throw Error('请选择 SVG、PDF 或 EPS。');
    return {digest,bytes:Buffer.from(format==='svg'?svg:printFile(width,height,layers,format==='pdf'))};
  }
  const output=await sharp(Buffer.from(svg),{limitInputPixels:limit}).ensureAlpha().raw().toBuffer();
  const delta=Buffer.alloc(data.length), pixels=width*height;
  let changed=0,err=0;
  for(let i=0;i<data.length;i+=4) {
    let d=Math.abs(data[i+3]-output[i+3]);
    for(let c=i;c<i+3;c++) d=Math.max(d,Math.abs(data[c]*data[i+3]-output[c]*output[i+3])/255);
    err+=d;
    delta[i]=delta[i+1]=delta[i+2]=245;
    if(d>24) {
      changed++;
      delta[i]=201;delta[i+1]=44;delta[i+2]=56;
    }
    delta[i+3]=255;
  }
  const diff=await sharp(delta,{raw:{width,height,channels:4}}).png().toBuffer();
  return {svg,digest,width,height,original,inks:layers.map(l=>l.ink),changed,pixels,
    mean:round(err/pixels),lossy:meta.format!=='png',diff:diff.toString('base64')};
}
