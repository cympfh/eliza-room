"""Eye geometry shared by the layer builder (python) and mirrored by the shader (JS).
Coordinates are sprite pixels (363x438). Curves are quadratics through (xA, xM, xB) control values."""
EYES = {
  "L": dict(xA=125.3, xB=161.8,
            top=(221.0, 211.5, 216.0),      # O upper edge = lash lower edge when open
            bot=(229.0, 239.8, 232.0),      # O lower edge
            rim=(213.5, 205.2, 210.0),      # outer (upper) edge of the lash band, open
            closed=(231.0, 234.5, 230.0),   # lash lower edge when closed
            iris=(146.5, 225.0, 12.5, 14.0)),
  "R": dict(xA=203.3, xB=239.6,
            top=(219.0, 211.5, 215.0),
            bot=(233.0, 239.8, 234.0),
            rim=(212.0, 205.2, 209.5),
            closed=(229.5, 234.0, 231.0),
            iris=(217.0, 225.0, 12.0, 14.0)),
}
def q(c, t):
    a, b, d = c
    return a*2*(t-.5)*(t-1) - b*4*t*(t-1) + d*2*t*(t-.5)
