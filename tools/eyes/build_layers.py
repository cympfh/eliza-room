import numpy as np, cv2, json, sys
from PIL import Image
from eyedef import EYES, q
SS = 4
ASSET = '/workspace/eliza-room/app/static/assets/'
W, H = 363, 438
base = np.asarray(Image.open('/workspace/eliza-room-work/orig_eliza_base.png').convert('RGBA')).astype(np.float32)
# raw closed-eye render (no alpha patch), same crop/scale as the base sprite
X0,Y0,X1,Y1=150,84,876,960
cl = Image.open('/workspace/eliza-room-work/v2_closed.jpg').convert('RGB').crop((X0,Y0,X1,Y1)).resize((W,H),Image.LANCZOS)
closed = np.asarray(cl).astype(np.float32)

def cover(fn):
    """supersampled coverage mask of predicate fn(x,y) on pixel centers"""
    ys, xs = np.mgrid[0:H*SS, 0:W*SS]
    x = (xs + .5)/SS; y = (ys + .5)/SS
    m = fn(x, y).astype(np.float32)
    return m.reshape(H, SS, W, SS).mean(axis=(1,3))

def region(e, ytop, ybot):
    def f(x, y):
        inx = (x >= e['xA']) & (x <= e['xB'])
        t = np.clip((x - e['xA'])/(e['xB']-e['xA']), 0, 1)
        return inx & (y >= ytop(t)) & (y <= ybot(t))
    return f

RB = np.zeros((H, W), np.float32); IR = np.zeros((H, W), np.float32)
O = np.zeros((H, W), np.float32); C = O.copy(); I = O.copy(); LB = O.copy()
for k, e in EYES.items():
    tp = lambda t, e=e: q(e['top'], t); bt = lambda t, e=e: q(e['bot'], t); rm = lambda t, e=e: q(e['rim'], t)
    O = np.maximum(O, cover(region(e, tp, bt)))
    C = np.maximum(C, cover(region(e, lambda t, rm=rm: rm(t) - 1.5, lambda t, tp=tp: tp(t) + 0.6)))
    RB = np.maximum(RB, cover(region(e, lambda t, rm=rm: rm(t) - 3.4, lambda t, rm=rm: rm(t) - 1.2)))
    IR = np.maximum(IR, cover(region(e, lambda t, tp=tp: tp(t) - 2.2, bt)))
    LB = np.maximum(LB, cover(region(e, lambda t, bt=bt: bt(t) - 0.2, lambda t, bt=bt: bt(t) + 3.4)))
    cx, cy, rx, ry = e['iris']
    I = np.maximum(I, cover(lambda x, y, cx=cx, cy=cy, rx=rx, ry=ry: ((x-cx)/rx)**2 + ((y-cy)/ry)**2 <= 1))

IR = (IR > 0.5).astype(np.float32); O = (O > 0.5).astype(np.float32); C = (C > 0.5).astype(np.float32); I = (I > 0.5).astype(np.float32); LB = (LB > 0.5).astype(np.float32)
rgb = base[..., :3]; a0 = base[..., 3]
def skin_like(p):
    r, g, b = p[..., 0], p[..., 1], p[..., 2]
    return (r > 214) & (g > 178) & (b > 160) & ((r-b) > 22) & ((r-b) < 85)
nonskin = ~skin_like(rgb)

# ---- skin fill: closed render, closed lashes removed, colour matched to base skin around the eyes
cm = (closed.mean(-1) < 200).astype(np.uint8)
cm = cv2.dilate(cm, np.ones((3, 3), np.uint8), iterations=1)
cl_clean = cv2.inpaint(closed.astype(np.uint8), cm, 4, cv2.INPAINT_TELEA).astype(np.float32)
distS = np.abs(rgb - np.array([251, 224, 209.])).sum(-1)
RBm = (RB > 0.3) * (distS > 12)
S = np.maximum(O, np.maximum(C * cv2.dilate(nonskin.astype(np.uint8), np.ones((3,3),np.uint8)).astype(np.float32), LB * nonskin))
Sb = cv2.dilate((S > 0).astype(np.uint8), np.ones((3, 3), np.uint8)).astype(np.float32)
ring = cv2.dilate((S > 0).astype(np.uint8), np.ones((9, 9), np.uint8)).astype(bool) & ~(Sb > 0)
ring &= skin_like(rgb) & skin_like(cl_clean)
off = (rgb[ring] - cl_clean[ring]).mean(0)
print('colour offset base-closed on skin ring:', off, 'n', ring.sum())
fill = np.clip(cl_clean + off, 0, 255)
# the base outside the socket must stay byte-identical, so hard mask (S>0.0), with 1px feather from supersampling only
Sm = (S > 0).astype(np.float32)
face = rgb.copy()
face = face * (1 - Sm[..., None]) + fill * Sm[..., None]
face_rgba = np.dstack([face, a0])

def save(name, rgb_, alpha):
    arr = np.dstack([np.clip(rgb_, 0, 255), np.clip(alpha, 0, 1) * 255]).astype(np.uint8)
    Image.fromarray(arr).save(name, optimize=True)

# ---- eye white: base pixels in O that are not iris; iris area filled with white
white_rgb = rgb.copy()
inI = (I > 0.5)
# colour for filling under the iris: the typical white
wp = rgb[(O > 0.99) & ~inI & (rgb.min(-1) > 205)]
wcol = np.median(wp, axis=0) if len(wp) else np.array([248, 244, 248.])
print('white fill', wcol)
white_rgb[inI] = wcol
# grey upper-lid shadow so the white isn't flat at the top (mirrors what is painted in the base)
white_alpha = O.copy()
save('eye_white.png', np.where(white_alpha[..., None] > 0, white_rgb, 0), white_alpha)

# ---- upper lash: dark pixels within the (wide) lash band C, alpha from non-skin-ness
dist = np.abs(rgb - np.array([251, 224, 209.])).sum(-1)
dark_a = np.clip((dist - 40) / 120, 0, 1)
lash_alpha = C * (dist > 35).astype(np.float32)   # C already stops at the opening edge
# pixels of O that are very dark (iris top / lash overlap) belong to iris; lash layer only above top(t)+0.6
save('eye_lash_upper.png', np.where(lash_alpha[..., None] > 0, rgb, 0), lash_alpha)

# ---- iris: base pixels inside ellipse and opening; above the opening top, replicate downwards pixel upward
iris_alpha = I * np.maximum(O, IR * (S > 0))
iris_rgb = rgb.copy()
# extend iris upward 5px (hidden under the lash) by copying the first visible row of each column
for x in range(W):
    col = np.where(iris_alpha[:, x] > 0.99)[0]
    if len(col):
        y0 = col.min()
        for dy in range(1, 6):
            if True:
                iris_rgb[y0-dy, x] = iris_rgb[y0, x]
                iris_alpha[y0-dy, x] = max(iris_alpha[y0-dy, x], 1.0 if (I[y0-dy, x] > 0 and lash_alpha[y0-dy, x] > 0.99) else 0)
save('eye_iris.png', np.where(iris_alpha[..., None] > 0, iris_rgb, 0), iris_alpha)

# ---- lower lash: non-skin pixels in the thin band under the opening
low_alpha = LB * (dist > 30).astype(np.float32) * (1 - O)
save('eye_lash_lower.png', np.where(low_alpha[..., None] > 0, rgb, 0), low_alpha)

# ---- eyelid skin: the skin fill restricted to the opening (what slides down over the eye)
lid_alpha = cv2.dilate(O.astype(np.uint8), np.ones((3, 1), np.uint8)).astype(np.float32)   # vertical only: keep the corner tails untouched
for sh in (1, 2, 3):
    lid_alpha = np.maximum(lid_alpha, np.roll(O, -sh, axis=0))   # extend upward under the lash
save('eye_lid_skin.png', fill, lid_alpha)

# ---- face base: everything else, socket filled with skin
Image.fromarray(face_rgba.astype(np.uint8)).save('face_base.png', optimize=True)

# ---- check: recomposite open state and diff against the original base
def over(dst, src_rgb, src_a):
    return dst * (1 - src_a[..., None]) + src_rgb * src_a[..., None]
comp = face.copy()
comp = over(comp, white_rgb, white_alpha)
comp = over(comp, iris_rgb, iris_alpha * white_alpha)
comp = over(comp, rgb, lash_alpha)
comp = over(comp, rgb, low_alpha)
d = np.abs(comp - rgb).sum(-1) * (a0 > 0)
box = np.zeros_like(d, bool); box[195:250, 110:260] = True
print('recomposite max diff', d[box].max(), 'mean in eye boxes', d[box].mean(), 'pixels>60:', (d[box] > 60).sum())
dd = np.clip(d * 3, 0, 255).astype(np.uint8)
Image.fromarray(dd[195:250, 110:260]).resize((150*6, 55*6), Image.NEAREST).save('diff_open.png')
json.dump({"offset": off.tolist()}, open('build_info.json', 'w'))
