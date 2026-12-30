# Builds the Neff Paving app icons (iOS AppIconNeff set, Android neff-flavor mipmaps) from the artwork.
# Usage: python3 mobile/branding/make_neff_icons.py mobile/branding/neff/app-icon-artwork.png <repo root> preview.png
import sys, os
from PIL import Image, ImageDraw, ImageFilter
import numpy as np
SRC, REPO = sys.argv[1], sys.argv[2]
MOB = os.path.join(REPO, 'mobile')

def down(a):
    h,w=a.shape[:2]; return a[:h//2*2,:w//2*2].reshape(h//2,2,w//2,2,*a.shape[2:]).sum((1,3))
def pushpull(img,w):
    if min(w.shape)<=2:
        return np.broadcast_to((img*w[...,None]).sum((0,1))/max(w.sum(),1e-9),img.shape).copy()
    pw=down(w); pi=down(img*w[...,None])
    small=pushpull(np.where(pw[...,None]>0,pi/np.maximum(pw,1e-9)[...,None],0),np.minimum(pw,1))
    up=small.repeat(2,0).repeat(2,1)
    up=np.pad(up,((0,img.shape[0]-up.shape[0]),(0,img.shape[1]-up.shape[1]),(0,0)),mode='edge')
    up=np.array(Image.fromarray(np.clip(up,0,255).astype('uint8')).filter(ImageFilter.GaussianBlur(1))).astype(float)
    return img*w[...,None]+up*(1-w[...,None])
def fill_outside(img, keep_mask_img, feather=3):
    a=np.asarray(img.convert('RGB')).astype(float)
    k=(np.asarray(keep_mask_img)>127).astype(float)
    out=pushpull(a,k)
    soft=np.asarray(keep_mask_img.filter(ImageFilter.GaussianBlur(feather))).astype(float)[...,None]/255
    return Image.fromarray(np.clip(a*soft+out*(1-soft),0,255).astype('uint8'))

# 1. Artwork inside the metal frame, with frame remnants in the corners painted over.
art=Image.open(SRC).convert('RGB')
inner=art.crop((40,38,1206,1204)).resize((1024,1024),Image.LANCZOS)
m=Image.new('L',(1024,1024),0); ImageDraw.Draw(m).rounded_rectangle((4,4,1019,1019),radius=310,fill=255)
clean=fill_outside(inner,m)

# 2. iOS: one opaque 1024 icon; iOS applies its own rounded mask.
ios=os.path.join(MOB,'ios/Resources/Assets.xcassets/AppIconNeff.appiconset'); os.makedirs(ios,exist_ok=True)
clean.save(os.path.join(ios,'AppIconNeff-1024.png'))

# 3. Android adaptive layer: 108dp canvas, 72dp visible; artwork at 66dp so circle masks keep the text.
C=1296; vp=C*72//108; content=C*66//108
canvas=Image.new('RGB',(C,C)); off=(C-content)//2
canvas.paste(clean.resize((content,content),Image.LANCZOS),(off,off))
km=Image.new('L',(C,C),0); ImageDraw.Draw(km).rectangle((off+2,off+2,off+content-3,off+content-3),fill=255)
fg=fill_outside(canvas,km,feather=4)
res=os.path.join(MOB,'android/android/app/src/neff/res')
for d,px in {'mdpi':48,'hdpi':72,'xhdpi':96,'xxhdpi':144,'xxxhdpi':192}.items():
    p=os.path.join(res,'mipmap-'+d); os.makedirs(p,exist_ok=True)
    fg.resize((px*108//48,)*2,Image.LANCZOS).save(os.path.join(p,'ic_launcher_foreground.png'))
    # Legacy icon (Android 7.x): the visible area with rounded corners.
    leg=fg.crop(((C-vp)//2,)*2+((C+vp)//2,)*2).resize((px*4,px*4),Image.LANCZOS)
    mk=Image.new('L',leg.size,0); ImageDraw.Draw(mk).rounded_rectangle((0,0,leg.width-1,leg.height-1),radius=leg.width//6,fill=255)
    leg=leg.convert('RGBA'); leg.putalpha(mk); leg.resize((px,px),Image.LANCZOS).save(os.path.join(p,'ic_launcher.png'))

# Previews
def squircle(n,e=5.0):
    y,x=np.mgrid[0:n,0:n]; u=np.abs((x+.5)/n*2-1); v=np.abs((y+.5)/n*2-1)
    return Image.fromarray((((u**e+v**e)<=1)*255).astype('uint8'))
def circle(n):
    k=Image.new('L',(n,n),0); ImageDraw.Draw(k).ellipse((0,0,n-1,n-1),fill=255); return k
def rr(n,r):
    k=Image.new('L',(n,n),0); ImageDraw.Draw(k).rounded_rectangle((0,0,n-1,n-1),radius=int(n*r),fill=255); return k
vis=fg.crop(((C-vp)//2,)*2+((C+vp)//2,)*2).resize((512,512),Image.LANCZOS)
sheet=Image.new('RGB',(4*552+40,600),(236,236,240)); d=ImageDraw.Draw(sheet)
items=[('iPhone',clean.resize((512,512),Image.LANCZOS),squircle(512)),('Android circle',vis,circle(512)),('Android squircle',vis,squircle(512,4)),('Android rounded',vis,rr(512,.18))]
for i,(t,im,mk) in enumerate(items):
    sheet.paste(im,(40+i*552,40),mk); d.text((40+i*552,565),t,fill=(40,40,40))
sheet.save(sys.argv[3])
