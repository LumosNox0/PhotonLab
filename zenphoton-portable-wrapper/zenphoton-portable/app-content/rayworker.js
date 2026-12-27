"use strict";(function(){var DISPERSION_COEFF,LAMBDA_RED,LAMBDA_VIOLET,NUM_BANDS,accumLoop,accumLoopSat,evenlySpacedWavelengths,lineLoop,needsForWavelength,renderLoop,renderLoopColor,wavelengthToRGB;NUM_BANDS=10;LAMBDA_RED=700;LAMBDA_VIOLET=400;DISPERSION_COEFF=0.0003;wavelengthToRGB=function(w){var b,factor,g,r;r=0.0;g=0.0;b=0.0;if(w>=380&&w<440){r=-(w-440)/(440-380);b=1.0;}else if(w>=440&&w<490){g=(w-440)/(490-440);b=1.0;}else if(w>=490&&w<510){g=1.0;b=-(w-510)/(510-490);}else if(w>=510&&w<580){r=(w-510)/(580-510);g=1.0;}else if(w>=580&&w<645){r=1.0;g=-(w-645)/(645-580);}else if(w>=645&&w<=700){r=1.0;}
factor=1.0;if(w>=380&&w<420){factor=0.3+0.7*(w-380)/(420-380);}else if(w>700&&w<=780){factor=0.3+0.7*(780-w)/(780-700);}
return[r*factor,g*factor,b*factor];};needsForWavelength=function(w){if(w>=620){return[true,false,false];}else if(w>=580){return[true,true,false];}else if(w>=520){return[false,true,false];}else if(w>=480){return[false,true,true];}else{return[false,false,true];}};evenlySpacedWavelengths=function(n){var i,l,ref,span,wavelengths;wavelengths=[];if(n<=1){wavelengths.push(550);}else{span=LAMBDA_RED-LAMBDA_VIOLET;for(i=l=0,ref=n;0<=ref?l<ref:l>ref;i=0<=ref?++l:--l){wavelengths.push(Math.round(LAMBDA_RED-(i*span/(n-1))));}}
return wavelengths;};lineLoop=function(c,i,e,b,y,g,u,v){var j,t;while(true){if(i>=e){return;}
t=b*(y-(y|0));c[j=i+v*(y|0)]+=b-t;c[j+v]+=t;y+=g;i+=u;if(i>=e){return;}
t=b*(y-(y|0));c[j=i+v*(y|0)]+=b-t;c[j+v]+=t;y+=g;i+=u;if(i>=e){return;}
t=b*(y-(y|0));c[j=i+v*(y|0)]+=b-t;c[j+v]+=t;y+=g;i+=u;if(i>=e){return;}
t=b*(y-(y|0));c[j=i+v*(y|0)]+=b-t;c[j+v]+=t;y+=g;i+=u;}};accumLoop=function(s,d){var e,i;i=0;e=s.length;while(true){d[i]+=s[i];i++;d[i]+=s[i];i++;d[i]+=s[i];i++;d[i]+=s[i];i++;if(i>=e){return;}}};accumLoopSat=function(s,d){var e,i;i=0;e=s.length;while(true){if((d[i]+=s[i])>0xFFFFFFFF){d[i]=0xFFFFFFFF;}
i++;if((d[i]+=s[i])>0xFFFFFFFF){d[i]=0xFFFFFFFF;}
i++;if((d[i]+=s[i])>0xFFFFFFFF){d[i]=0xFFFFFFFF;}
i++;if((d[i]+=s[i])>0xFFFFFFFF){d[i]=0xFFFFFFFF;}
i++;if(i>=e){return;}}};this.testClampedArray=function(){var c;c=new Uint8ClampedArray(1);c[0]=300;return c[0]===255;};if(this.testClampedArray()){renderLoop=function(s,d,b){var i,j,n;i=0;j=0;n=s.length;while(true){d[i++]=d[i++]=d[i++]=s[j++]*b;d[i++]=0xFF;d[i++]=d[i++]=d[i++]=s[j++]*b;d[i++]=0xFF;d[i++]=d[i++]=d[i++]=s[j++]*b;d[i++]=0xFF;d[i++]=d[i++]=d[i++]=s[j++]*b;d[i++]=0xFF;if(j>=n){return;}}};}else{renderLoop=function(s,d,b){var i,j,n,v;i=0;j=0;n=s.length;while(true){v=0|(s[j++]*b);if(v>255){v=255;}
d[i++]=d[i++]=d[i++]=v;d[i++]=0xFF;v=0|(s[j++]*b);if(v>255){v=255;}
d[i++]=d[i++]=d[i++]=v;d[i++]=0xFF;v=0|(s[j++]*b);if(v>255){v=255;}
d[i++]=d[i++]=d[i++]=v;d[i++]=0xFF;v=0|(s[j++]*b);if(v>255){v=255;}
d[i++]=d[i++]=d[i++]=v;d[i++]=0xFF;if(j>=n){return;}}};}
renderLoopColor=function(arrays,bands,d,b,accurate,imgWidth){var band,bl,cb,cg,cr,g,i,j,k,l,n,nb,r,ref,v,vC,vL,vR;i=0;j=0;nb=bands.length;n=0;if(arrays.length>0){n=arrays[0].length;}
while(true){r=0;g=0;bl=0;for(k=l=0,ref=nb;0<=ref?l<ref:l>ref;k=0<=ref?++l:--l){band=bands[k];if(accurate&&n>1){vC=arrays[k][j];vL=(j%imgWidth)>0?arrays[k][j-1]:0;vR=(j%imgWidth)<imgWidth-1?arrays[k][j+1]:0;v=(vL*0.25+vC*0.5+vR*0.25)*band.intensity*b;}else{v=arrays[k][j]*band.intensity*b;}
if(v!==0){cr=band.color[0];cg=band.color[1];cb=band.color[2];r+=v*cr;g+=v*cg;bl+=v*cb;}}
j++;d[i++]=r;d[i++]=g;d[i++]=bl;d[i++]=0xFF;if(j>=n){return;}}};this.trace=function(msg){var R,a,accurateDispersion,activeBands,b,band,bandCount,c0,cos,ct,cxF,d,dx,dy,et,f,fill,g,h,height,i1,intensity,j,j1,k,k1,l,l1,lambda,lb,len,len1,len2,len3,len4,len5,len6,len7,len8,lens,lenses,lg,lightColor,lightX,lightY,localRays,lr,lx,ly,m,nb,needs,numRays,o,offset,p,q,r,random,rawColors,rayDirX,rayDirY,rayOriginX,rayOriginY,ref,ref1,s,scaleB,scaleG,scaleR,segments,sin,sqrt,src,sumB,sumG,sumR,t,traceBand,tt,wSum,wavelengths,weight,width,x,z;width=msg.width;height=msg.height;lightX=msg.lightX;lightY=msg.lightY;segments=msg.segments;lenses=msg.lenses||[];numRays=msg.numRays;sqrt=Math.sqrt;random=Math.random;sin=Math.sin;cos=Math.cos;lightColor=msg.lightColor||[1.0,1.0,1.0];bandCount=msg.bandCount||1;if(bandCount<1){bandCount=1;}else if(bandCount>NUM_BANDS){bandCount=NUM_BANDS;}
accurateDispersion=msg.accurateDispersion;lr=lightColor[0]||0.0;lg=lightColor[1]||0.0;lb=lightColor[2]||0.0;if(lr<0){lr=0;}else if(lr>1){lr=1;}
if(lg<0){lg=0;}else if(lg>1){lg=1;}
if(lb<0){lb=0;}else if(lb>1){lb=1;}
activeBands=[];if(bandCount>1){wavelengths=evenlySpacedWavelengths(bandCount);for(k=l=0,ref=bandCount;0<=ref?l<ref:l>ref;k=0<=ref?++l:--l){lambda=wavelengths[k];needs=needsForWavelength(lambda);intensity=1.0;if(needs[0]){intensity*=lr;}
if(needs[1]){intensity*=lg;}
if(needs[2]){intensity*=lb;}
if(intensity<=0){continue;}
offset=DISPERSION_COEFF*(LAMBDA_RED-lambda);activeBands.push({idx:k,intensity:intensity,offset:offset,color:wavelengthToRGB(lambda),counts:new Uint32Array(width*height)});}}else{activeBands.push({idx:0,intensity:1.0,offset:0.0,color:[lr,lg,lb],counts:new Uint32Array(width*height)});}
if(accurateDispersion&&bandCount>1&&activeBands.length>1){rawColors=(function(){var len1,m,results;results=[];for(m=0,len1=activeBands.length;m<len1;m++){band=activeBands[m];results.push(band.color.slice());}
return results;})();nb=activeBands.length;for(k=m=0,ref1=nb;0<=ref1?m<ref1:m>ref1;k=0<=ref1?++m:--m){r=0.0;g=0.0;b=0.0;wSum=0.0;for(d=o=-2;o<3;d=++o){j=k+d;if(j<0||j>=nb){continue;}
weight=1.0-Math.abs(d)*0.5;if(weight<=0.0){continue;}
src=rawColors[j];r+=weight*src[0];g+=weight*src[1];b+=weight*src[2];wSum+=weight;}
if(wSum>0.0){activeBands[k].color[0]=r/wSum;activeBands[k].color[1]=g/wSum;activeBands[k].color[2]=b/wSum;}}}
if(bandCount>1){sumR=0.0;sumG=0.0;sumB=0.0;for(p=0,len1=activeBands.length;p<len1;p++){band=activeBands[p];sumR+=band.color[0];sumG+=band.color[1];sumB+=band.color[2];}
scaleR=sumR>0.0?lr/sumR:0.0;scaleG=sumG>0.0?lg/sumG:0.0;scaleB=sumB>0.0?lb/sumB:0.0;for(q=0,len2=activeBands.length;q<len2;q++){band=activeBands[q];band.color[0]*=scaleR;band.color[1]*=scaleG;band.color[2]*=scaleB;}
if(sumR<=0.0){fill=lr/activeBands.length;for(x=0,len3=activeBands.length;x<len3;x++){band=activeBands[x];band.color[0]+=fill;}}
if(sumG<=0.0){fill=lg/activeBands.length;for(z=0,len4=activeBands.length;z<len4;z++){band=activeBands[z];band.color[1]+=fill;}}
if(sumB<=0.0){fill=lb/activeBands.length;for(i1=0,len5=activeBands.length;i1<len5;i1++){band=activeBands[i1];band.color[2]+=fill;}}}
if(activeBands.length===0){return{counts:[],bands:[],width:width,height:height};}
for(j1=0,len6=segments.length;j1<len6;j1++){s=segments[j1];dx=s.x1-s.x0;dy=s.y1-s.y0;len=Math.sqrt(dx*dx+dy*dy);s.xn=-dy/len;s.yn=dx/len;s.d1=s.diffuse;s.r2=s.d1+s.reflective;s.t3=s.r2+s.transmissive;s.ior=s.ior||1.5;if(s.ior!==s.ior||s.ior<1.0){s.ior=1.0;}else if(s.ior>2.0){s.ior=2.0;}}
for(k1=0,len7=lenses.length;k1<len7;k1++){lens=lenses[k1];if(lens.diffuse==null){lens.diffuse=0.0;}
if(lens.reflective==null){lens.reflective=0.0;}
if(lens.transmissive==null){lens.transmissive=1.0;}
lens.ior=lens.ior||1.5;if(lens.ior!==lens.ior||lens.ior<1.0){lens.ior=1.0;}else if(lens.ior>2.0){lens.ior=2.0;}
lens.d1=lens.diffuse;lens.r2=lens.d1+lens.reflective;lens.t3=lens.r2+lens.transmissive;dx=lens.x1-lens.x0;dy=lens.y1-lens.y0;lens._L=Math.sqrt(dx*dx+dy*dy);if(lens._L<=0){lens._invalid=true;continue;}
lens._cx=(lens.x0+lens.x1)/2.0;lens._cy=(lens.y0+lens.y1)/2.0;lens._cos=dy/lens._L;lens._sin=-dx/lens._L;r=lens.r||12;f=lens.f||0;lens._convex=f>=0;a=Math.max(lens._L*0.5,r);lens._a=a;tt=a*Math.min(1.0,Math.abs(f)/2500.0);if(tt>a){tt=a;}
lens._tt=tt;lens._flat=tt<0.5;if(lens._flat){h=0.5;lens._flatH=h;lens._frontX=-h;lens._backX=h;lens._R=0.0;lens._frontCx=0.0;lens._backCx=0.0;lens._rimX=0.0;lens._edgeT=1.0;}else if(lens._convex){R=(a*a+tt*tt)/(2.0*tt);c0=(a*a-tt*tt)/(2.0*tt);lens._R=R;lens._frontCx=c0;lens._backCx=-c0;lens._rimX=0;}else{ct=Math.max(1.0,a*0.05);et=2.0*tt+ct;lens._edgeT=et;cxF=(a*a+(et*et-ct*ct)/4.0)/(ct-et);R=Math.abs(cxF+ct/2.0);lens._R=R;lens._frontCx=cxF;lens._backCx=-cxF;lens._rimX=et/2.0;}}
traceBand=function(dirX,dirY,origX,origY,bandOffset,bandCounts,bandColor){var bounces,br,c,closestDist,closestLens,closestLensDist,closestSeg,cosI,cosT,cox,coy,cr,currentMedium,det,disc,dot,eta,gradient,hX,hY,hitDist,i,insideLens,intX,intY,intery,ior,isLens,l1,lastSeg,len10,len11,len12,len8,len9,lensIsEntry,lensLocalX,lensLocalY,lensNormalX,lensNormalY,lox,loy,m1,mag,n1,n2,nx,ny,o1,oc1x,oc1y,oc2x,oc2y,ocx,ocy,ox,oy,p1,px,py,q1,rayDirX,rayDirY,rayOriginX,rayOriginY,roots,s1x,s1y,sDx,sDy,sin2T,surf,surfX,surfaces,t,u,wnx,wny,x0,x05,x1,x15,xend,xgap,xn,xpxl1,xpxl2,y0,y1,yend,yn,ypxl1,ypxl2;rayDirX=dirX;rayDirY=dirY;rayOriginX=origX;rayOriginY=origY;lastSeg=null;insideLens=null;currentMedium=1.0;lensNormalX=0;lensNormalY=0;lensLocalX=0;lensLocalY=0;for(l1=0,len8=lenses.length;l1<len8;l1++){lens=lenses[l1];if(lens._invalid){continue;}
lox=(origX-lens._cx)*lens._cos+(origY-lens._cy)*lens._sin;loy=-(origX-lens._cx)*lens._sin+(origY-lens._cy)*lens._cos;if(Math.abs(loy)>lens._a){continue;}
if(lens._flat){if(lox>lens._frontX&&lox<lens._backX){insideLens=lens;currentMedium=lens.ior+bandOffset;break;}}else if(lens._convex){oc1x=lox-lens._frontCx;oc1y=loy;if(oc1x*oc1x+oc1y*oc1y>lens._R*lens._R){continue;}
oc2x=lox-lens._backCx;oc2y=loy;if(oc2x*oc2x+oc2y*oc2y>lens._R*lens._R){continue;}
insideLens=lens;currentMedium=lens.ior+bandOffset;break;}else{if(lox<-lens._rimX||lox>lens._rimX){continue;}
oc1x=lox-lens._frontCx;oc1y=loy;if(oc1x*oc1x+oc1y*oc1y<lens._R*lens._R){continue;}
oc2x=lox-lens._backCx;oc2y=loy;if(oc2x*oc2x+oc2y*oc2y<lens._R*lens._R){continue;}
insideLens=lens;currentMedium=lens.ior+bandOffset;break;}}
bounces=1000;while(bounces--){closestDist=1e38;closestSeg=null;for(m1=0,len9=segments.length;m1<len9;m1++){s=segments[m1];if(s===lastSeg){continue;}
s1x=s.x0;s1y=s.y0;sDx=s.x1-s1x;sDy=s.y1-s1y;det=sDx*rayDirY-sDy*rayDirX;if(Math.abs(det)<1e-12){continue;}
cox=s1x-rayOriginX;coy=s1y-rayOriginY;t=(sDx*coy-sDy*cox)/det;u=(rayDirX*coy-cox*rayDirY)/det;if(u<0||u>1){continue;}
if(t<0){continue;}
if(t<closestDist){closestDist=t;closestSeg=s;}}
closestLensDist=1e38;closestLens=null;lensIsEntry=false;for(o1=0,len10=lenses.length;o1<len10;o1++){lens=lenses[o1];if(lens._invalid){continue;}
ox=(rayOriginX-lens._cx)*lens._cos+(rayOriginY-lens._cy)*lens._sin;oy=-(rayOriginX-lens._cx)*lens._sin+(rayOriginY-lens._cy)*lens._cos;dx=rayDirX*lens._cos+rayDirY*lens._sin;dy=-rayDirX*lens._sin+rayDirY*lens._cos;surfaces=[{cx:lens._frontCx,cy:0,isFront:true},{cx:lens._backCx,cy:0,isFront:false}];for(p1=0,len11=surfaces.length;p1<len11;p1++){surf=surfaces[p1];if(lens._flat){surfX=surf.isFront?lens._frontX:lens._backX;if(Math.abs(dx)<1e-12){continue;}
t=(surfX-ox)/dx;if(t<=1e-6||t>=closestLensDist){continue;}
px=ox+t*dx;py=oy+t*dy;if(py>lens._a||py<-lens._a){continue;}
nx=surf.isFront?-1.0:1.0;ny=0.0;wnx=nx*lens._cos-ny*lens._sin;wny=nx*lens._sin+ny*lens._cos;if(rayDirX*wnx+rayDirY*wny<0){lensIsEntry=true;}else{lensIsEntry=false;}
closestLensDist=t;closestLens=lens;lensNormalX=wnx;lensNormalY=wny;lensLocalX=px;lensLocalY=py;continue;}
ocx=ox-surf.cx;ocy=oy-surf.cy;cr=lens._R;b=ocx*dx+ocy*dy;c=ocx*ocx+ocy*ocy-cr*cr;disc=b*b-c;if(disc<0){continue;}
roots=[-b-sqrt(disc),-b+sqrt(disc)];for(q1=0,len12=roots.length;q1<len12;q1++){t=roots[q1];if(t>1e-6&&t<closestLensDist){px=ox+t*dx;py=oy+t*dy;if(py>lens._a||py<-lens._a){continue;}
if(surf.isFront){if(lens._convex){if(px>lens._rimX){continue;}}else{if(px<-lens._rimX){continue;}}}else{if(lens._convex){if(px<lens._rimX){continue;}}else{if(px>lens._rimX){continue;}}}
nx=(px-surf.cx)/cr;ny=(py-surf.cy)/cr;if(!lens._convex){nx=-nx;ny=-ny;}
wnx=nx*lens._cos-ny*lens._sin;wny=nx*lens._sin+ny*lens._cos;if(rayDirX*wnx+rayDirY*wny<0){lensIsEntry=true;}else{lensIsEntry=false;}
closestLensDist=t;closestLens=lens;lensNormalX=wnx;lensNormalY=wny;lensLocalX=px;lensLocalY=py;}}}}
if(insideLens&&closestLens===insideLens){lensIsEntry=false;}
if(closestLens&&(!closestSeg||closestLensDist<closestDist)){hitDist=closestLensDist;isLens=true;}else{if(!closestSeg){break;}
hitDist=closestDist;isLens=false;}
intX=rayOriginX+hitDist*rayDirX;intY=rayOriginY+hitDist*rayDirY;x0=rayOriginX;y0=rayOriginY;x1=intX;y1=intY;dx=x1-x0;dy=y1-y0;if(dx<0){dx=-dx;}
if(dy<0){dy=-dy;}
if(dy>dx){t=x0;x0=y0;y0=t;t=x1;x1=y1;y1=t;hX=width;hY=1;}else{hX=1;hY=width;}
if(x0>x1){t=x0;x0=x1;x1=t;t=y0;y0=y1;y1=t;}
dx=x1-x0;dy=y1-y0;if(dx>1e-6){gradient=dy/dx;br=128*sqrt(dx*dx+dy*dy)/dx;}else{gradient=0;br=0;}
x05=x0+0.5;xend=x05|0;yend=y0+gradient*(xend-x0);xgap=br*(1-x05+xend);xpxl1=xend+1;ypxl1=yend|0;i=hX*xend+hY*ypxl1;bandCounts[i]+=xgap*(1-yend+ypxl1);bandCounts[i+hY]+=xgap*(yend-ypxl1);intery=yend+gradient;x15=x1+0.5;xpxl2=x15|0;yend=y1+gradient*(xpxl2-x1);xgap=br*(x15-xpxl2);ypxl2=yend|0;i=hX*xpxl2+hY*ypxl2;bandCounts[i]+=xgap*(1-yend+ypxl2);bandCounts[i+hY]+=xgap*(yend-ypxl2);lineLoop(bandCounts,hX*xpxl1,hX*xpxl2,br,intery,gradient,hX,hY);if(isLens){lens=closestLens;if(lensIsEntry){r=random();if(r<lens.d1){t=random()*6.283185307179586;rayDirX=sin(t);rayDirY=cos(t);insideLens=null;rayOriginX=intX;rayOriginY=intY;continue;}else if(r<lens.r2){nx=lensNormalX;ny=lensNormalY;d=2*(rayDirX*nx+rayDirY*ny);rayDirX-=d*nx;rayDirY-=d*ny;insideLens=null;rayOriginX=intX;rayOriginY=intY;continue;}else if(r<lens.t3){nx=lensNormalX;ny=lensNormalY;dot=rayDirX*nx+rayDirY*ny;if(dot>0){nx=-nx;ny=-ny;dot=-dot;}
cosI=-dot;eta=1.0/(lens.ior+bandOffset);sin2T=eta*eta*(1.0-cosI*cosI);if(sin2T>1.0){rayDirX-=2*dot*nx;rayDirY-=2*dot*ny;}else{cosT=sqrt(1.0-sin2T);rayDirX=eta*rayDirX+(eta*cosI-cosT)*nx;rayDirY=eta*rayDirY+(eta*cosI-cosT)*ny;}
mag=sqrt(rayDirX*rayDirX+rayDirY*rayDirY);if(mag>0){rayDirX/=mag;rayDirY/=mag;}
insideLens=lens;currentMedium=lens.ior+bandOffset;rayOriginX=intX;rayOriginY=intY;continue;}else{break;}}
nx=lensNormalX;ny=lensNormalY;dot=rayDirX*nx+rayDirY*ny;if(dot>0){nx=-nx;ny=-ny;dot=-dot;}
cosI=-dot;eta=(lens.ior+bandOffset)/1.0;sin2T=eta*eta*(1.0-cosI*cosI);if(sin2T>1.0){rayDirX-=2*dot*nx;rayDirY-=2*dot*ny;}else{cosT=sqrt(1.0-sin2T);rayDirX=eta*rayDirX+(eta*cosI-cosT)*nx;rayDirY=eta*rayDirY+(eta*cosI-cosT)*ny;mag=sqrt(rayDirX*rayDirX+rayDirY*rayDirY);if(mag>0){rayDirX/=mag;rayDirY/=mag;}
insideLens=null;currentMedium=1.0;}
rayOriginX=intX;rayOriginY=intY;continue;}
r=random();rayOriginX=intX;rayOriginY=intY;lastSeg=closestSeg;if(r<closestSeg.d1){t=random()*6.283185307179586;rayDirX=sin(t);rayDirY=cos(t);}else if(r<closestSeg.r2){xn=closestSeg.xn;yn=closestSeg.yn;d=2*(xn*rayDirX+yn*rayDirY);rayDirX-=d*xn;rayDirY-=d*yn;}else if(r<closestSeg.t3){ior=closestSeg.ior;n2=ior+bandOffset;if(n2!==currentMedium){xn=closestSeg.xn;yn=closestSeg.yn;dot=rayDirX*xn+rayDirY*yn;if(dot>0){xn=-xn;yn=-yn;dot=-dot;}
cosI=-dot;n1=currentMedium;eta=n1/n2;sin2T=eta*eta*(1.0-cosI*cosI);if(sin2T>1.0){rayDirX-=2*dot*xn;rayDirY-=2*dot*yn;}else{cosT=sqrt(1.0-sin2T);rayDirX=eta*rayDirX+(eta*cosI-cosT)*xn;rayDirY=eta*rayDirY+(eta*cosI-cosT)*yn;currentMedium=n2;}
mag=sqrt(rayDirX*rayDirX+rayDirY*rayDirY);if(mag>0){rayDirX/=mag;rayDirY/=mag;}}}else{break;}}};lx=lightX;ly=lightY;localRays=numRays;while(localRays--){t=random()*6.283185307179586;rayOriginX=lx;rayOriginY=ly;rayDirX=sin(t);rayDirY=cos(t);for(l1=0,len8=activeBands.length;l1<len8;l1++){band=activeBands[l1];traceBand(rayDirX,rayDirY,rayOriginX,rayOriginY,band.offset,band.counts,band.color);}}
return{counts:(function(){var len9,m1,results;results=[];for(m1=0,len9=activeBands.length;m1<len9;m1++){band=activeBands[m1];results.push(band.counts);}
return results;})(),bands:activeBands,width:width,height:height};};this.job_trace=function(msg){var band,c,transfer;c=this.trace(msg);transfer=(function(){var l,len1,ref,results;ref=c.counts;results=[];for(l=0,len1=ref.length;l<len1;l++){band=ref[l];results.push(band.buffer);}
return results;})();return this.postMessage({'job':msg.job,'cookie':msg.cookie,'numRays':msg.numRays,'counts':transfer,'bands':c.bands,'width':c.width,'height':c.height},transfer);};this.job_accumulate=function(msg){var b,k,l,m,ref,ref1,results,results1,srcs;srcs=msg.counts;if(msg.cookie>this.cookie){this.accumulator=(function(){var l,len1,results;results=[];for(l=0,len1=srcs.length;l<len1;l++){b=srcs[l];results.push(new Uint32Array(b));}
return results;})();this.bandInfo=msg.bands;this.width=msg.width||this.width;this.height=msg.height||this.height;this.raysTraced=msg.numRays;return this.cookie=msg.cookie;}else if(msg.cookie===this.cookie){this.raysTraced+=msg.numRays;if(this.raysTraced>=0xffffff){results=[];for(k=l=0,ref=this.accumulator.length;0<=ref?l<ref:l>ref;k=0<=ref?++l:--l){results.push(accumLoopSat(new Uint32Array(srcs[k]),this.accumulator[k]));}
return results;}else{results1=[];for(k=m=0,ref1=this.accumulator.length;0<=ref1?m<ref1:m>ref1;k=0<=ref1?++m:--m){results1.push(accumLoop(new Uint32Array(srcs[k]),this.accumulator[k]));}
return results1;}}};this.job_render=function(msg){var br,n,pix,width_;n=0;if(this.accumulator.length>0){n=this.accumulator[0].length;}else{n=(this.width||0)*(this.height||0);}
pix=new Uint8ClampedArray(4*n);br=Math.exp(1+10*msg.exposure)/this.raysTraced;width_=this.width||0;renderLoopColor(this.accumulator,this.bandInfo||[],pix,br,msg.accurateDispersion,width_);return this.postMessage({'job':msg.job,'cookie':this.cookie,'raysTraced':this.raysTraced,'pixels':pix.buffer},[pix.buffer]);};this.job_firstTrace=function(msg){var c;c=this.trace(msg);this.accumulator=c.counts;this.bandInfo=c.bands;this.width=c.width;this.height=c.height;this.raysTraced=msg.numRays;this.cookie=msg.cookie;return this.job_render(msg);};this.onmessage=(function(_this){return function(event){var e,msg;msg=event.data;try{return _this['job_'+msg.job](msg);}catch(error){e=error;return _this.postMessage({'job':'error','error':e.message||String(e),'stack':e.stack||''});}};})(this);}).call(this);