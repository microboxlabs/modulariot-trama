import math, json
PHI=(1+5**.5)/2; A=48.0; S5=5**.5
INK="#13273d"; AMB="#e08a28"; TILE_BG="#f5f5f2"
SOLID="M0 -71.78 A77.67 77.67 0 1 1 0 71.78 A77.67 77.67 0 1 1 0 -71.78 Z M12 -72 L96 -137 L84 -60 L107.33 -60 L84 -36 Z M-84 -36 L-107.33 -60 L-84 -60 L-96 -137 L-12 -72 Z M-77.67 0 A29.67 29.67 0 1 0 -18.33 0 A29.67 29.67 0 1 0 -77.67 0 Z M18.33 0 A29.67 29.67 0 1 0 77.67 0 A29.67 29.67 0 1 0 18.33 0 Z M0 -18.33 A44.5 44.5 0 0 0 0 41 A44.5 44.5 0 0 0 0 -18.33 Z"
BEAK="M-12 18 L0 24 L12 18 L12 21 L0 27 L-12 21 Z"
RING=A/PHI; IRIS=A/PHI**2; PUPIL=A/PHI**3; CROSS=A*5**.25
T=512.0; RX=0.225*T
f=lambda v:f"{v:.2f}"

# gaze along the owl's own axis; offsets are powers of phi (iris, pupil), in owl units
GAZE={'centro':(0,0),'phi':(A/PHI**4,A/PHI**3),'tangente':(A/PHI**3,A/PHI**2)}

def rot(v,deg):
    c,s=math.cos(math.radians(deg)),math.sin(math.radians(deg)); return (v[0]*c-v[1]*s, v[0]*s+v[1]*c)
def add(p,q,k=1): return (p[0]+k*q[0],p[1]+k*q[1])
def dist(p,q): return math.hypot(p[0]-q[0],p[1]-q[1])

def layout(theta, crown=None, H=None, apx=T*2**.5/8, station=2.0):
    """theta: clockwise tilt of the owl. The mesh centre sits on the owl's axis, `station` modules past the crown."""
    s=apx/A; u=rot((0,-1),theta)
    if H is None: H=add(crown,u,-CROSS*s)
    crown=add(H,u,CROSS*s); M=add(crown,u,station*apx)
    return dict(theta=theta,s=s,apx=apx,u=u,H=H,crown=crown,M=M)

def owl(L,gaze='phi',ink=INK,amb=AMB):
    gi,gp=GAZE[gaze]
    g=f'<g transform="translate({f(L["H"][0])} {f(L["H"][1])}) rotate({L["theta"]}) scale({L["s"]:.5f})">'
    g+=f'<path d="{SOLID}" fill="{ink}"/>'
    for ex in (-A,A):
        g+=f'<circle cx="{ex}" cy="{f(-gi)}" r="{f(IRIS)}" fill="{amb}"/><circle cx="{ex}" cy="{f(-gp)}" r="{f(PUPIL)}" fill="{ink}"/>'
    return g+f'<path d="{BEAK}" fill="{ink}"/></g>'

def arc(P,Q,C,R):
    cr=(P[0]-C[0])*(Q[1]-C[1])-(P[1]-C[1])*(Q[0]-C[0])
    return f'A{f(R)} {f(R)} 0 0 {1 if cr>0 else 0} {f(Q[0])} {f(Q[1])}'

def neck(c1,r1,c2,r2,Rf):
    """Bridge between two blots: two arcs of a circle of radius Rf tangent to both."""
    d=dist(c1,c2); e=((c2[0]-c1[0])/d,(c2[1]-c1[1])/d); n=(-e[1],e[0])
    a_,b_=r1+Rf,r2+Rf; x=(d*d+a_*a_-b_*b_)/(2*d); h=math.sqrt(a_*a_-x*x)
    out=[]
    for sg in (1,-1):
        F=(c1[0]+x*e[0]+sg*h*n[0], c1[1]+x*e[1]+sg*h*n[1])
        T1=add(c1,(F[0]-c1[0],F[1]-c1[1]),r1/a_); T2=add(c2,(F[0]-c2[0],F[1]-c2[1]),r2/b_)
        out.append((F,T1,T2))
    (Fp,T1p,T2p),(Fm,T1m,T2m)=out
    return (f'M{f(T1p[0])} {f(T1p[1])} {arc(T1p,T2p,Fp,Rf)} L{f(T2m[0])} {f(T2m[1])} {arc(T2m,T1m,Fm,Rf)} Z', h-Rf, out)

STYLES={'red':(3,1.0),'tinta':(3,PHI),'beso':(2,1/PHI**2)}   # (power of phi for the centre blot, fillet / parent radius)
def tree(L,depth=3,style='red'):
    """Golden Cayley tree: every blot has three bridges 120 deg apart; each generation is 1/phi of the one before."""
    pw,ff=STYLES[style]
    apx=L['apx']; r0=apx/PHI**pw; nodes=[(L['M'],r0,0,None)]; necks=[]
    def grow(i,dirs,Ln,k):
        if k>depth: return
        p,r,_,_=nodes[i]
        for d in dirs:
            c=add(p,d,Ln); nodes.append((c,r/PHI,k,i)); j=len(nodes)-1
            necks.append(neck(p,r,c,r/PHI,r*ff)); grow(j,[rot(d,60),rot(d,-60)],Ln/PHI,k+1)
    back=(-L['u'][0],-L['u'][1])
    grow(0,[back,rot(back,120),rot(back,-120)],apx/PHI,1)
    return nodes,necks

def mesh(L,depth=3,ink=INK,amb=AMB,wash=.17,style='red'):
    nodes,necks=tree(L,depth,style)
    g=f'<g fill="{ink}" opacity="{wash}">'+''.join(f'<path d="{n[0]}"/>' for n in necks)
    g+=''.join(f'<circle cx="{f(c[0])}" cy="{f(c[1])}" r="{f(r)}"/>' for c,r,_,_ in nodes)+'</g>'
    c,r,_,_=nodes[0]
    return g+f'<circle cx="{f(c[0])}" cy="{f(c[1])}" r="{f(r)}" fill="{amb}"/>'

def icon(L,depth=3,gaze='phi',cid='c',bg=TILE_BG,style='red'):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><clipPath id="{cid}"><rect width="512" height="512" rx="{f(RX)}"/></clipPath></defs>'
            f'<g clip-path="url(#{cid})"><rect width="512" height="512" fill="{bg}"/>{mesh(L,depth,style=style)}{owl(L,gaze)}</g></svg>')

def lynx_boundary(L,step=1.0):
    """Sample points on the Lynx outline, in tile coordinates."""
    pts=[]
    for cx in (-A/PHI,A/PHI):
        for i in range(720): 
            t=math.radians(i/2); pts.append((cx+PHI*A*math.cos(t), PHI*A*math.sin(t)))
    tuft=[(12,-72),(96,-137),(84,-60),(107.33,-60),(84,-36)]
    for sg in (1,-1):
        P=[(sg*x,y) for x,y in tuft]
        for a,b in zip(P,P[1:]+P[:1]):
            for i in range(200): pts.append((a[0]+(b[0]-a[0])*i/200, a[1]+(b[1]-a[1])*i/200))
    return [add(L['H'],rot((x*L['s'],y*L['s']),L['theta'])) for x,y in pts]

def report(L,depth=3,name='',style='red'):
    nodes,necks=tree(L,depth,style); B=lynx_boundary(L)
    inq=[p for p in B if p[0]>256.01 and p[1]<255.99]
    clear=min(dist(p,c)-r for p in B for c,r,_,_ in nodes)
    ext=max(dist(L['M'],c)+r for c,r,_,_ in nodes)
    gap=min(dist(a[0],b[0])-a[1]-b[1] for i,a in enumerate(nodes) for j,b in enumerate(nodes) if j>i and b[3]!=i and a[3]!=j)
    xs=[c[0]-r for c,r,_,_ in nodes]+[c[0]+r for c,r,_,_ in nodes]; ys=[c[1]-r for c,r,_,_ in nodes]+[c[1]+r for c,r,_,_ in nodes]
    eyes=[add(L['H'],rot((sg*A*L['s'],0),L['theta'])) for sg in (-1,1)]
    eye_margin=min(min(e[0],e[1],512-e[0],512-e[1])-RING*L['s'] for e in eyes)
    tips=[add(L['H'],rot((sg*96*L['s'],-137*L['s']),L['theta'])) for sg in (-1,1)]
    return dict(name=name,a_px=round(L['apx'],2),scale=round(L['s'],4),H=[round(v,1) for v in L['H']],crown=[round(v,1) for v in L['crown']],M=[round(v,1) for v in L['M']],
        lynx_points_in_quadrant=len(inq),mesh_bbox=[round(min(xs),1),round(min(ys),1),round(max(xs),1),round(max(ys),1)],
        mesh_extent_in_a=round(ext/L['apx'],3),clearance_px=round(clear,1),clearance_in_a=round(clear/L['apx'],2),min_gap_between_blots=round(gap,2),
        neck_halfwidth_over_parent=round(necks[0][1]/nodes[0][1],4),phi_m3=round(PHI**-3,4),eye_margin_px=round(eye_margin,1),ear_tips=[[round(v,1) for v in t] for t in tips],nodes=len(nodes))

if __name__=='__main__':
    L45=layout(45,crown=(256,256))
    L30=layout(30,H=(205,404),station=2.0)
    V={'hero':icon(L45,3,'phi','h'),'d2':icon(L45,2,'phi','h2'),'d1':icon(L45,1,'phi','h1'),
       'tan':icon(L45,3,'tangente','t'),'cen':icon(L45,3,'centro','z'),'a30':icon(L30,3,'phi','a')}
    for k,v in V.items(): open(f'r3_{k}.svg','w').write(v)
    json.dump(V,open('v3.json','w'))
    for L,n in ((L45,'45'),(L30,'30')): print(json.dumps(report(L,3,n)))
