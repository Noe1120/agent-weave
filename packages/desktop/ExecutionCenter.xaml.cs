using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using Team.Core;

namespace Team;

public partial class ExecutionCenter : Window
{
    readonly Func<IWorkspaceApi> api;
    readonly ProjectSnapshot project;
    readonly DispatcherTimer poll = new() { Interval = TimeSpan.FromSeconds(3) };
    string? before;
    int generation;
    bool closed, busy;
    bool IsHistory => History.IsChecked == true;

    public ExecutionCenter(Window owner, ProjectSnapshot project, Func<IWorkspaceApi> api)
    {
        InitializeComponent();
        Owner = owner;
        this.project = project;
        this.api = api;
        Title = project.Project.Name + " — 执行中心";
        Loaded += async (_, _) => await Load();
        Closed += (_, _) => { closed = true; generation++; poll.Stop(); };
        History.Checked += SwitchPage;
        History.Unchecked += SwitchPage;
        poll.Tick += async (_, _) => await Load();
    }

    async void SwitchPage(object sender, RoutedEventArgs e)
    {
        Entries.ItemsSource = null;
        before = null;
        Counts.Text = Empty.Text = "";
        Older.Visibility = Visibility.Collapsed;
        await Load();
    }
    async void RefreshClick(object sender, RoutedEventArgs e) => await Load();
    async void OlderClick(object sender, RoutedEventArgs e) => await Load(true);

    async Task Load(bool append = false)
    {
        if (closed || busy) return;
        poll.Stop();
        var version = ++generation;
        var path = $"projects/{project.Project.Id}/executions";
        if (IsHistory) path += "?history=1";
        if (append && before is not null) path += "&before=" + before;
        Older.IsEnabled = false;
        try
        {
            var page = await api().GetAsync<ExecutionPage>(path);
            if (version != generation) return;
            var selected = (Entries.SelectedItem as ExecutionItem)?.RuntimeId;
            var items = append ? Entries.Items.Cast<ExecutionItem>().Concat(page.Items).ToArray() : page.Items;
            Entries.ItemsSource = items;
            Entries.SelectedItem = items.FirstOrDefault(x => x.RuntimeId == selected) ?? items.FirstOrDefault();
            before = page.Before;
            Older.Visibility = before is null ? Visibility.Collapsed : Visibility.Visible;
            Empty.Text = items.Length > 0 ? "" : IsHistory ? "暂无释放记录" : "当前没有执行记录";
            Counts.Text = IsHistory ? $"已加载 {items.Length} 条" : $"运行中 {items.Count(x => x.Phase == "running")} · 排队 {items.Count(x => x.CanCancel)}";
            Error.Text = "";
            if (!IsHistory && items.Any(x => x.Phase is "running" or "queued")) poll.Start();
        }
        catch (Exception ex) { if (version == generation) Error.Text = FormWindow.Explain(ex); }
        finally { if (version == generation) Older.IsEnabled = true; }
    }

    void SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        var item = Entries.SelectedItem as ExecutionItem;
        Details.DataContext = item;
        Details.Visibility = item is null ? Visibility.Collapsed : Visibility.Visible;
        CancelQueued.Visibility = !IsHistory && item?.CanCancel == true ? Visibility.Visible : Visibility.Collapsed;
        RetryReport.Visibility = IsHistory && item?.Report?.CanRetry == true ? Visibility.Visible : Visibility.Collapsed;
        SavedPath.Text = "";
        OpenTask.Visibility = !IsHistory && item is not null ? Visibility.Visible : Visibility.Collapsed;
        Report.Text = item?.Report?.Detail ?? (IsHistory ? "未记录脱敏摘要" : "");
    }

    async void RetryClick(object sender, RoutedEventArgs e)
    {
        if (busy || !IsHistory || Entries.SelectedItem is not ExecutionItem { Report: { CanRetry: true } report } item) return;
        generation++;
        busy = true;
        IsEnabled = false;
        Error.Text = "";
        try
        {
            var body = JsonSerializer.SerializeToElement(new { project_id = project.Project.Id, runtime_id = item.RuntimeId });
            var saved = await api().PostAsync<ExecutionView>("execution/retry-report", body);
            if (closed) return;
            var updated = item with { Report = report with { CanRetry = false, FileSaved = true } };
            var items = Entries.Items.Cast<ExecutionItem>().Select(x => x.RuntimeId == item.RuntimeId ? updated : x).ToArray();
            Entries.ItemsSource = items;
            Entries.SelectedItem = updated;
            Entries.ScrollIntoView(updated);
            SavedPath.Text = "脱敏报告已保存：" + saved.ReportPath;
        }
        catch (ApiException ex) when (ex.Code == "EXECUTION_REPORT_NOT_PENDING") { Error.Text = "该记录已更新，请刷新释放历史。"; }
        catch (ApiException ex) when (ex.Code == "EXECUTION_REPORT_WRITE_FAILED") { Error.Text = "请检查执行目录是否可写或已有同名文件，再重试保存。"; }
        catch (Exception ex) { Error.Text = FormWindow.Explain(ex); }
        finally { busy = false; IsEnabled = true; Older.IsEnabled = true; }
    }

    async void OpenClick(object sender, RoutedEventArgs e)
    {
        if (Entries.SelectedItem is not ExecutionItem item || IsHistory) return;
        var task = project.Tasks.FirstOrDefault(x => x.Id == item.TaskId);
        if (task is null) { Error.Text = "请刷新项目后重新打开。"; return; }
        poll.Stop();
        generation++;
        new ExecutionWindow(this, project.Project.Id, task, api).ShowDialog();
        await Load();
    }

    async void CancelClick(object sender, RoutedEventArgs e)
    {
        if (busy || IsHistory || Entries.SelectedItem is not ExecutionItem { CanCancel: true } item) return;
        poll.Stop();
        generation++;
        busy = true;
        string? failure = null;
        try
        {
            if (MessageBox.Show(this, $"取消「{item.Title}」的排队并撤销本次批准？再次执行需要重新批准。",
                "取消排队", MessageBoxButton.OKCancel, MessageBoxImage.Question, MessageBoxResult.Cancel) == MessageBoxResult.OK)
            {
                IsEnabled = false;
                var body = JsonSerializer.SerializeToElement(new { project_id = project.Project.Id, runtime_id = item.RuntimeId });
                await api().PostAsync<ExecutionView>("execution/cancel-queued", body);
            }
        }
        catch (ApiException ex) when (ex.Code == "EXECUTION_NOT_QUEUED") { failure = "任务已经离开队列，取消请求未生效。"; }
        catch (Exception ex) { failure = FormWindow.Explain(ex); }
        finally { busy = false; IsEnabled = true; }
        await Load();
        if (failure is not null) Error.Text = failure;
    }
}
