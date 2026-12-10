# Eye layers

`app/static/assets/eye/*.png` are the separated eye layers (sprite px, 363x438, all the same canvas):

| file | what |
|---|---|
| `face_base.png` | the whole bust with both eye sockets filled with skin |
| `eye_white.png` | eye white (also the clip mask for the iris) |
| `eye_iris.png` | iris + pupil + highlights |
| `eye_lid_skin.png` | skin that slides down over the eye as the lid closes |
| `eye_lash_upper.png` | upper lash / lid line (bent down to the closed arc) |
| `eye_lash_lower.png` | lower lash |

`build_layers.py` rebuilds them from the original bust (`orig_eliza_base.png`) and the closed-eye render (`v2_closed.jpg`, used only to
get skin colour for the socket fill). Eye geometry lives in `eyedef.py` and is mirrored in `EYES` in `app/static/avatar.js`.
Re-composing all layers with the eye fully open reproduces the original bust (max diff on edges only).

Debug URL params: `?eyeopen=0..1` forces the eye-open value, `?freeze=1` stops head motion, `?dpr=4` raises the canvas pixel ratio cap.
