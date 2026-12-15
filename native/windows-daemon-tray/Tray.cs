// Lightweight Windows notification-area companion (`t3-daemon-tray.exe`) compiled by
// `scripts/custom/windows-daemon-tray.ts` and spawned by `apps/server/src/custom/desktopDaemon.ts`.
// Modes: `--tray <desktopExe> <t3Home>` hosts the tray icon/menu; `--login <desktopExe> <t3Home>`
// launches the packaged desktop binary with `--daemon-start` from HKCU Run at Windows sign-in.

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

static class Tray {
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run", RunValue = "T3 Code daemon";
    static string Q(string p) { return "\"" + p.TrimEnd('\\') + "\""; }

    // Strip Electron-as-Node and daemon flags inherited from the server child so the UI boots normally.
    static void OpenDesktop(string exe, string home, bool bg) {
        var info = new ProcessStartInfo(exe, bg ? "--daemon-start" : "") { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(exe) };
        info.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
        info.EnvironmentVariables.Remove("T3CODE_CUSTOM_SHARED_DAEMON");
        info.EnvironmentVariables["T3CODE_HOME"] = home;
        using (Process.Start(info)) {}
    }

    [STAThread]
    static void Main(string[] args) {
        if (args.Length != 3) return;
        string exe = args[1], home = args[2];
        if (args[0] == "--login") { OpenDesktop(exe, home, true); return; }
        if (args[0] != "--tray") return;
        Application.EnableVisualStyles();
        using (var window = new Control())
        using (var icon = Icon.ExtractAssociatedIcon(exe))
        using (var menu = new ContextMenuStrip())
        using (var tray = new NotifyIcon { Icon = icon, Text = "T3 Code · Server", ContextMenuStrip = menu })
        using (var run = Registry.CurrentUser.CreateSubKey(RunKey)) {
            // Force hidden WinForms handle creation so the background stdin-EOF thread can call
            // `BeginInvoke` to exit cleanly when the parent daemon closes stdin or dies; stdout `"stop"`
            // signals the server bridge to shut down.
            var handle = window.Handle;
            var zh = System.Globalization.CultureInfo.CurrentUICulture.Name.StartsWith("zh");
            string login = Q(Application.ExecutablePath) + " --login " + Q(exe) + " " + Q(home);
            var start = new ToolStripMenuItem(zh ? "登录 Windows 时启动服务端" : "Start server at Windows sign-in");
            menu.Opening += (s, e) => start.Checked = String.Equals(run.GetValue(RunValue) as string, login, StringComparison.OrdinalIgnoreCase);
            start.Click += (s, e) => { if (start.Checked) run.DeleteValue(RunValue, false); else run.SetValue(RunValue, login, RegistryValueKind.String); };
            menu.Items.AddRange(new ToolStripItem[] {
                new ToolStripMenuItem(zh ? "打开 T3 Code" : "Open T3 Code", null, (s, e) => OpenDesktop(exe, home, false)),
                start, new ToolStripSeparator(),
                new ToolStripMenuItem(zh ? "停止服务端" : "Stop server", null, (s, e) => { Console.WriteLine("stop"); Console.Out.Flush(); }),
            });
            tray.DoubleClick += (s, e) => OpenDesktop(exe, home, false);
            tray.Visible = true;
            var input = Console.OpenStandardInput();
            System.Threading.ThreadPool.QueueUserWorkItem(delegate {
                try { while (input.ReadByte() != -1) {} } catch (IOException) {}
                if (window.IsHandleCreated) window.BeginInvoke(new Action(Application.ExitThread));
            });
            Application.Run();
            tray.Visible = false;
        }
    }
}
