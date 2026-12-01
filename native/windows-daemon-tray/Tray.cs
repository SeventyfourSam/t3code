using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

static class Tray {
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string RunValue = "T3 Code daemon";

    static string Quote(string path) { return "\"" + path.TrimEnd('\\') + "\""; }

    static void OpenDesktop(string exe, string home, bool background) {
        var info = new ProcessStartInfo(exe, background ? "--daemon-start" : "") {
            UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(exe)
        };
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
            var handle = window.Handle;
            var zh = System.Globalization.CultureInfo.CurrentUICulture.Name.StartsWith("zh");
            menu.Items.Add(zh ? "打开 T3 Code" : "Open T3 Code", null, (s, e) => OpenDesktop(exe, home, false));
            string login = Quote(Application.ExecutablePath) + " --login " + Quote(exe) + " " + Quote(home);
            var start = new ToolStripMenuItem(zh ? "登录 Windows 时启动服务端" : "Start server at Windows sign-in");
            menu.Opening += (s, e) => start.Checked = String.Equals(run.GetValue(RunValue) as string, login, StringComparison.OrdinalIgnoreCase);
            start.Click += (s, e) => {
                if (start.Checked) run.DeleteValue(RunValue, false);
                else run.SetValue(RunValue, login, RegistryValueKind.String);
            };
            menu.Items.Add(start);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(zh ? "停止服务端" : "Stop server", null, (s, e) => {
                Console.WriteLine("stop"); Console.Out.Flush();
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
