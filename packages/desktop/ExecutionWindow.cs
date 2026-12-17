using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;
using Team.Core;
namespace Team;

/// <summary>
/// One task's execution, in three explicit steps: prepare (launches nothing),
/// invite (registers the platform's own connection), approve and run once.
/// Every step is a separate button; nothing advances on its own or retries.
/// </summary>
public sealed class ExecutionWindow : Window
{
    readonly string project;
    readonly Draft task;
    readonly Func<IWorkspaceApi> api;
    readonly TextBlock step = new() { FontSize = 15, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 4, 0, 0) };
    readonly TextBlock facts = new() { FontSize = 12, Margin = new Thickness(0, 8, 0, 0), TextWrapping = TextWrapping.Wrap };
    readonly TextBlock warning = new() { Margin = new Thickness(0, 12, 0, 0), TextWrapping = TextWrapping.Wrap, Foreground = new SolidColorBrush(Color.FromRgb(146, 56, 45)) };
    readonly TextBlock error = new() { Margin = new Thickness(0, 10, 0, 0), TextWrapping = TextWrapping.Wrap, Foreground = new SolidColorBrush(Color.FromRgb(146, 56, 45)) };
    readonly TextBox limit = new() { Text = "30000", Width = 110, MaxLength = 5, HorizontalAlignment = HorizontalAlignment.Left };
    readonly StackPanel limitRow = new() { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 12, 0, 0) };
    readonly Button action = new() { MinWidth = 120 };
    readonly Button release = new() { Content = "释放", Margin = new Thickness(0, 0, 8, 0) };
    readonly DispatcherTimer poll = new() { Interval = TimeSpan.FromSeconds(1) };
    ExecutionView view = new("idle", null, null, null, null, null, null, null, null, null, null);
    bool busy, closed;
    int loadVersion;
    public ExecutionWindow(Window owner, string project, Draft task, Func<IWorkspaceApi> api)
    {
        Owner = owner; this.project = project; this.task = task; this.api = api;
        Title = "执行任务"; Width = 520; SizeToContent = SizeToContent.Height; ResizeMode = ResizeMode.NoResize;
        WindowStartupLocation = WindowStartupLocation.CenterOwner; ShowInTaskbar = false;
        var body = new StackPanel { Margin = new Thickness(24, 20, 24, 8) };
        body.Children.Add(new TextBlock { Text = task.Title, FontSize = 16, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis });
        body.Children.Add(step); body.Children.Add(facts);
        var label = new TextBlock { Text = "用量上限", VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 10, 0) };
        limitRow.Children.Add(label); limitRow.Children.Add(limit); limitRow.Children.Add(new TextBlock { Text = "tokens", VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(8, 0, 0, 0), Foreground = (Brush)FindResource("Muted") });
        AutomationProperties.SetName(limit, "用量上限"); AutomationProperties.SetAutomationId(limit, "ExecutionLimit");
        body.Children.Add(limitRow); body.Children.Add(warning); body.Children.Add(error);
        var footer = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(24, 12, 24, 20) };
        var close = new Button { Content = "关闭", Margin = new Thickness(0, 0, 8, 0) }; close.Click += (_, _) => Close();
        action.Style = (Style)FindResource("PrimaryButton");
        footer.Children.Add(release); footer.Children.Add(close); footer.Children.Add(action);
        var root = new DockPanel(); DockPanel.SetDock(footer, Dock.Bottom); root.Children.Add(footer); root.Children.Add(body); Content = root;
        AutomationProperties.SetAutomationId(action, "ExecutionAction"); AutomationProperties.SetAutomationId(release, "ExecutionRelease");
        AutomationProperties.SetAutomationId(error, "ExecutionError"); AutomationProperties.SetLiveSetting(step, AutomationLiveSetting.Polite);
        action.Click += async (_, _) => await Act();
        release.Click += async (_, _) =>
        {
            var selected = view;
            var prompt = selected.Phase switch
            {
                "queued" => "取消排队并撤销本次批准？再次执行需要重新批准。",
                "running" => "释放会请求结束本次执行，已产生的用量仍可能计费。继续释放吗？",
                _ => null
            };
            if (prompt is not null && MessageBox.Show(this, prompt, "执行任务", MessageBoxButton.OKCancel,
                MessageBoxImage.Question, MessageBoxResult.Cancel) != MessageBoxResult.OK) return;
            await Send(selected.ReleaseCommand, selected.ReleasePayload);
        };
        poll.Tick += async (_, _) => { poll.Stop(); if (!busy && !closed) await Load(true); };
        Loaded += async (_, _) => await Load();
        Closed += (_, _) => { closed = true; loadVersion++; poll.Stop(); };
        PreviewKeyDown += (_, e) => { if (e.Key == Key.Escape) { Close(); e.Handled = true; } };
    }
    bool Mine => view.TaskId == task.Id && view.ProjectId == project;
    void Render()
    {
        var other = !view.Idle && !Mine;
        var canPrepare = task is { State: "draft", AssigneeId: not null };
        step.Text = other ? "任务不匹配" : view.ReportPath is not null ? "已释放" : !view.Idle ? view.Step
            : canPrepare ? "尚未准备" : "请先恢复任务并指定负责人";
        facts.Text = Mine && view.Blocked ? "待核实的任务 ID：" + view.BlockingTaskId
            : view.ReportPath is { } path ? "脱敏报告已保存：" + path : view.Idle || other ? "准备只在本机开一个读取入口，不启动客户端。"
            : view.ProfileLine + (view.Reads is { } r ? $" · 已读取任务 {r.Reads} 次" : "");
        limitRow.Visibility = view.Prepared && view.Phase != "report_pending" && !view.Stale && view.ConnectionId is not null && Mine ? Visibility.Visible : Visibility.Collapsed;
        warning.Text = limitRow.Visibility == Visibility.Visible ? "批准后会启动一次该客户端并产生模型费用；只执行一次，失败不会自动重试。用量上限是软上限，金额未知。" : "";
        (action.Content, action.Visibility) = other || view.Phase == "report_pending" || view.Stale || (view.Idle && !canPrepare) ? ("", Visibility.Collapsed)
            : view.Idle ? ("准备", Visibility.Visible)
            : view.Prepared && view.ConnectionId is null ? ("邀请连接", Visibility.Visible)
            : view.Prepared ? ("批准并执行一次", Visibility.Visible)
            : ("", Visibility.Collapsed);
        release.Visibility = !view.Idle && !view.Blocked && Mine ? Visibility.Visible : Visibility.Collapsed;
        release.Content = view.Phase switch { "queued" => "取消排队", "report_pending" => "重试保存报告", _ => "释放" };
        action.IsEnabled = release.IsEnabled = !busy;
        poll.Stop();
        if (!closed && !busy && view.Waiting) poll.Start();
    }
    async Task Load(bool wait = false)
    {
        var version = ++loadVersion;
        try {
            var path = "execution?task_id=" + task.Id;
            if (wait && view.Waiting) path += $"&since={view.RuntimeId}:{view.Phase}";
            var result = await api().GetAsync<ExecutionView>(path);
            if (version != loadVersion) return;
            view = result; error.Text = "";
        }
        catch (Exception ex) { if (version == loadVersion) error.Text = FormWindow.Explain(ex); }
        if (version == loadVersion) Render();
    }
    Task Act() => view.Idle ? Send("execution/prepare", new { project_id = project, task_id = task.Id })
        : view.ConnectionId is null ? Send("execution/invite", new { runtime_id = view.RuntimeId })
        : int.TryParse(limit.Text, out var n) && n is >= 1 and <= 30000 ? Send("execution/run", new { runtime_id = view.RuntimeId, soft_tokens = n })
        : Fail("用量上限填 1 到 30000 之间的整数。");
    Task Fail(string text) { error.Text = text; limit.Focus(); return Task.CompletedTask; }
    async Task Send(string path, object payload)
    {
        if (busy) return; busy = true; loadVersion++; error.Text = ""; Render();
        try { view = await api().PostAsync<ExecutionView>(path, JsonSerializer.SerializeToElement(payload, ApiClient.Json)); }
        catch (ApiException ex) { await Load(); error.Text = Explain(ex.Code) ?? ex.UserMessage; }
        catch (Exception ex) { await Load(); error.Text = FormWindow.Explain(ex); }
        finally { busy = false; Render(); }
    }
    static string? Explain(string code) => code switch
    {
        "EXECUTION_RELEASE_INCOMPLETE" => "释放未完成。请查看本次执行目录内的 release-report.json。",
        "EXECUTION_NOT_QUEUED" => "任务已经离开队列，取消请求未生效。",
        "EXECUTION_REPORT_WRITE_FAILED" => "脱敏摘要已保存。请检查执行目录后重试保存报告。",
        "CLIENT_NOT_PINNED" => "本机还没有固定此客户端。在数据库所在目录的 clients.json 里登记后再试。",
        "CLIENT_PROFILE_MISMATCH" => "当前 provider、模型或路由与固定配置不符，请核对后重新准备。",
        "CLIENT_PIN_MISMATCH" => "本机客户端程序和固定值不一致，已拒绝。请重新固定。",
        "CLIENT_NOT_SUPPORTED" => "此客户端尚未接入任务执行。",
        "DSH_HOST_NOT_CONFIGURED" => "DSH 尚未配置受信任务宿主。",
        "TASK_NEEDS_ACTIVE_ASSIGNEE" => "任务需要分配给一个启用中的成员。",
        "CONNECTION_EXISTS" => "该成员已有有效连接，请先在成员窗口核对并撤销需要替换的连接。",
        "EXECUTION_ALREADY_PREPARED" => "此任务已准备。",
        "TASK_ALREADY_PREPARED" or "EXECUTION_EXIT_UNKNOWN" => "上一次执行的退出状态需要核实。",
        "EXECUTION_TASK_CHANGED" => "任务或成员已变更，请先释放。",
        "EXECUTION_ALREADY_STARTED" => "这次批准已经用过，不会再执行。",
        "EXECUTION_BUSY" => "上一个操作还没完成。",
        _ => null
    };
}
