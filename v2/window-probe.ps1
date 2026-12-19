# Detect the first app-sized top-level window even on a hidden desktop.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WindowProbe {
  delegate bool Visitor(IntPtr h, IntPtr arg);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visitor v, IntPtr arg);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect bounds);
  struct Rect { public int L,T,R,B; }
  public static bool Found(uint pid) {
    bool found=false;
    EnumWindows((h,arg)=>{
      uint owner;
      Rect r;
      GetWindowThreadProcessId(h,out owner);
      if(owner==pid && GetWindowRect(h,out r) && r.R-r.L>=480 && r.B-r.T>=320)
        found=true;
      return !found;
    },IntPtr.Zero);
    return found;
  }
}
'@
