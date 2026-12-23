// Compiled in the wallpaper observer, never in Electron's main thread.
export const liveSource = String.raw`
using System;
using System.Drawing;

using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.IO;
using System.Text;
using System.Threading;


public sealed class AuroraWallpaper : IDisposable {
  [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr w, uint kind);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w, out Bounds r);
  [DllImport("user32.dll")] static extern int GetClassName(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr w, IntPtr dc, uint flags);
  delegate bool Visit(IntPtr w,IntPtr arg);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr w, Visit f, IntPtr arg);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit f, IntPtr arg);
  struct Bounds {public int x,y,right,bottom;}
  static string Class(IntPtr w) {
    var s=new StringBuilder(128); GetClassName(w,s,s.Capacity); return s.ToString();
  }
  static uint Owner(IntPtr w) { uint id; GetWindowThreadProcessId(w,out id); return id; }
  readonly uint pid;
  IntPtr host, wallpaper;
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc, int[] info, uint usage, out IntPtr bits, IntPtr section, uint offset);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr bmp);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr bmp);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool GdiFlush();
  static volatile string request;
  string current;
  public bool Pending { get { return request!=current; } }
  static AuroraWallpaper() {
    var reader=new Thread(()=>{
      try {
        string line;
        while((line=Console.ReadLine())!=null) request=line;
      } catch(IOException) {}
    });
    reader.IsBackground=true;
    reader.Start();
  }
  IntPtr dc, bitmap, old, bits;
  int width, height;
  int[] row, pixels, columns;
  int left, top, lastWidth, lastHeight, lastSize;
  int pendingJump;
  public int Idle {get; private set;}
  public AuroraWallpaper(uint processId) { pid=processId; }

  bool FindHost() {
    var shell=GetShellWindow();
    if(shell==IntPtr.Zero || Class(shell)!="Progman") return false;
    var explorer=Owner(shell);
    host=IntPtr.Zero;
    EnumWindows((top,l)=>{
      if(top!=shell && (Owner(top)!=explorer || Class(top)!="WorkerW")) return true;
      bool safe=true;
      IntPtr found=IntPtr.Zero;
      EnumChildWindows(top,(w,a)=>{
        if(!IsWindowVisible(w)) return true;
        var name=Class(w);
        if(Owner(w)==pid && name.StartsWith("WPEDesktop")) found=w;
        else if(Owner(w)!=explorer || (name!="WorkerW" && name!="SHELLDLL_DefView" &&
                name!="SysListView32" && name!="SysHeader32")) safe=false;
        return safe;
      },IntPtr.Zero);
      if(!safe || found==IntPtr.Zero) return true;
      host=top; wallpaper=found; return false;
    },IntPtr.Zero);
    return host!=IntPtr.Zero;
  }

  public string Read() {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    Bounds b;
    if(!FindHost() || !GetWindowRect(host,out b)) return "live";
    int w=b.right-b.x, h=b.bottom-b.y;
    if(w<64 || h<64 || (long)w*h>17000000) return "live";
    if(old==IntPtr.Zero || width!=w || height!=h) {
      Dispose();
      width=w; height=h;
      dc=CreateCompatibleDC(IntPtr.Zero);
      if(dc==IntPtr.Zero) return "live";
      int[] info={40,w,-h,0x200001,0,0,0,0,0,0};
      bitmap=CreateDIBSection(dc,info,0,out bits,IntPtr.Zero,0);
      if(bitmap==IntPtr.Zero || bits==IntPtr.Zero) return "live";
      old=SelectObject(dc,bitmap);
      if(old==IntPtr.Zero) return "live";
    }
    var bounds=new Rectangle(b.x,b.y,w,h);
    current=request;
    if(current==null) return "";
    var region=Array.ConvertAll(current.Split(','),s=>int.Parse(s));
    var crop=Rectangle.Intersect(bounds,new Rectangle(region[0],region[1],region[2],region[3]));
    int cw=crop.Width, ch=crop.Height;
    if(cw<=0 || ch<=0) return "live";
    if(!PrintWindow(host,dc,3)) return "live";
    GdiFlush();
    if(GetAncestor(wallpaper,2)!=host || Owner(wallpaper)!=pid) return "live";
    double ratio=Math.Min(1,Math.Min(1280.0/Math.Max(cw,ch),Math.Sqrt(800000.0/(cw*ch))));
    int sw=Math.Max(1,(int)(cw*ratio)), sh=Math.Max(1,(int)(ch*ratio));
    bool black=true,changed=left!=crop.X || top!=crop.Y || cw!=lastWidth || ch!=lastHeight;
    var start=bits+((crop.Y-b.y)*w+crop.X-b.x)*4;
    // Compare a sparse grid to the last accepted crop, before touching its pixels.
    // Confirm only broad exposure jumps. Motion and gradual fades pass immediately.
    if(!changed) {
      int brighter=0, darker=0;
      for(int j=0;j<12;j++) {
        int y=(2*j+1)*sh/24;
        int offset=(int)((y+0.5)*ch/sh)*w;
        for(int k=0;k<16;k++) {
          int x=(2*k+1)*sw/32;
          int color=Marshal.ReadInt32(start,(offset+columns[x])*4);
          int delta=Luma(color)-Luma(pixels[y*sw+x]);
          if(delta>32) brighter++;
          if(delta<-32) darker++;
        }
      }
      int jump=brighter>=128 ? 1 : darker>=128 ? -1 : 0;
      if(jump!=0 && jump!=pendingJump) {
        pendingJump=jump;
        Idle=0;
        return "";
      }
    }
    pendingJump=0;
    if(cw!=lastWidth || ch!=lastHeight) {
      row=new int[cw]; pixels=new int[sw*sh]; columns=new int[sw];
      for(int x=0;x<sw;x++) columns[x]=(int)((x+0.5)*cw/sw);
    }
    for(int y=0;y<sh;y++) {
        Marshal.Copy(start+(int)((y+0.5)*ch/sh)*w*4,row,0,cw);
        for(int x=0;x<sw;x++) {
          int color=row[columns[x]] & 0xffffff;
          if(color!=0) black=false;
          int i=y*sw+x;
          if(pixels[i]!=color) changed=true;
          pixels[i]=color;
        }
      }
    if(black) return "live";
    if(!changed) { Idle++; return ""; }
    var pin=GCHandle.Alloc(pixels,GCHandleType.Pinned);
    try {
      using(var source=new Bitmap(sw,sh,sw*4,PixelFormat.Format32bppRgb,pin.AddrOfPinnedObject())) {
        for(int pass=0;pass<2;pass++) {
          using(var stream=new MemoryStream()) {
            if(pass==0) source.Save(stream,ImageFormat.Jpeg);
            else {
              double shrink=Math.Min(0.75,Math.Sqrt(165000.0/Math.Max(1,(double)lastSize)));
              int tw=Math.Max(1,(int)(sw*shrink)), th=Math.Max(1,(int)(sh*shrink));
              using(var scaled=new Bitmap(source,tw,th)) scaled.Save(stream,ImageFormat.Jpeg);
            }
            int size=(int)stream.Length;
            lastSize=size;
            if(size>196608) continue;
            Idle=0;
            left=crop.X; top=crop.Y; lastWidth=cw; lastHeight=ch;
            return cw+"|"+ch+"|frame|"+Convert.ToBase64String(stream.GetBuffer(),0,size)+"|"+left+"|"+top;
          }
        }
      }
    } finally { pin.Free(); }
    return "live";
  }

  static int Luma(int rgb) {
    return (54*((rgb>>16)&255)+183*((rgb>>8)&255)+19*(rgb&255))>>8;
  }

  public void Dispose() {
    if(old!=IntPtr.Zero) SelectObject(dc,old);
    if(bitmap!=IntPtr.Zero) DeleteObject(bitmap);
    if(dc!=IntPtr.Zero) DeleteDC(dc);
    bitmap=old=dc=bits=IntPtr.Zero;
    lastWidth=lastHeight=0; Idle=0;
  }
}
`
