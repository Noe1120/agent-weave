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
    readonly DispatcherTimer searchDelay = new() { Interval = TimeSpan.FromMilliseconds(300) };
    readonly ExecutionList list = new();
    int generation;
    bool closed, busy;
    bool IsHistory => History.IsChecked == true;
    string Filter => ResultFilter.SelectedValue as string ?? "";

    public ExecutionCenter(Window owner, ProjectSnapshot project, Func<IWorkspaceApi> api)
    {
        InitializeComponent();
        Owner = owner;
        this.project = project;
        this.api = api;
        Title = project.Project.Name + " — 执行中心";
        Entries.ItemsSource = list.Items;
        Loaded += async (_, _) => await Load();
        Closed += (_, _) => { closed = true; generation++; poll.Stop(); searchDelay.Stop(); };
        History.Checked += SwitchPage;
        History.Unchecked += SwitchPage;
        ResultFilter.SelectionChanged += SwitchPage;
        HistorySearch.TextChanged += (_, _) =>
        {
            ResetPage();
            searchDelay.Start();
        };
        HistorySearch.KeyDown += async (_, e) =>
        {
            if (e.Key != System.Windows.Input.Key.Enter) return;
            e.Handled = true;
            await Load();
        };
        searchDelay.Tick += async (_, _) => await Load();
        poll.Tick += async (_, _) => await Load();
    }

    void ResetPage()
    {
        generation++;
        searchDelay.Stop();
        list.Clear();
        Counts.Text = Empty.Text = Error.Text = SavedPath.Text = "";
        Older.Visibility = Visibility.Collapsed;
    }

    async void SwitchPage(object sender, RoutedEventArgs e)
    {
        HistoryTools.Visibility = IsHistory ? Visibility.Visible : Visibility.Collapsed;
        ResetPage();
        await Load();
    }
    async void RefreshClick(object sender, RoutedEventArgs e) => await Load();
    async void OlderClick(object sender, RoutedEventArgs e) => await Load(true);

    async Task Load(bool append = false)
    {
        if (closed || busy) return;
        poll.Stop();
        searchDelay.Stop();
        var version = ++generation;
        var path = list.Path(project.Project.Id, IsHistory, HistorySearch.Text, Filter, append);
        Older.IsEnabled = false;
        try
        {
            var page = await api().GetAsync<ExecutionPage>(path);
            if (version != generation) return;
            var selected = (Entries.SelectedItem as ExecutionItem)?.RuntimeId;
            list.Apply(page, append);
            if (!append || Entries.SelectedItem is null)
                Entries.SelectedItem = list.Items.FirstOrDefault(x => x.RuntimeId == selected) ?? list.Items.FirstOrDefault();
            ShowCounts();
            Error.Text = "";
            ResumePolling();
        }
        catch (Exception ex) { if (version == generation) Error.Text = FormWindow.Explain(ex); }
        finally { if (version == generation) Older.IsEnabled = true; }
    }

    void ResumePolling()
    {
        if (!closed && !IsHistory && list.Items.Any(x => x.Phase is "running" or "queued")) poll.Start();
    }

    void ShowCounts()
    {
        var items = list.Items;
        Older.Visibility = list.Before is null ? Visibility.Collapsed : Visibility.Visible;
        Counts.Text = IsHistory
            ? $"已加载 {items.Count} 条"
            : $"运行中 {items.Count(x => x.Phase == "running")} · 排队 {items.Count(x => x.CanCancel)}";
        if (!list.IsEmpty) Empty.Text = "";
        else if (!IsHistory) Empty.Text = "当前没有执行记录";
        else Empty.Text = Filter.Length > 0 || !string.IsNullOrWhiteSpace(HistorySearch.Text)
            ? "没有匹配的释放记录" : "暂无释放记录";
    }

    void SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        var item = Entries.SelectedItem as ExecutionItem;
        Details.DataContext = item;
        Details.Visibility = item is null ? Visibility.Collapsed : Visibility.Visible;
        CancelQueued.Visibility = !IsHistory && item?.CanCancel == true ? Visibility.Visible : Visibility.Collapsed;
        RetryReport.Visibility = item?.CanRetryReport == true ? Visibility.Visible : Visibility.Collapsed;
        SavedPath.Text = "";
        OpenTask.Visibility = !IsHistory && item is not null ? Visibility.Visible : Visibility.Collapsed;
        Report.Text = item?.Report?.Detail ?? (IsHistory ? "未记录脱敏摘要" : "");
    }

    async void RetryClick(object sender, RoutedEventArgs e)
    {
        if (busy || Entries.SelectedItem is not ExecutionItem { CanRetryReport: true } item) return;
        poll.Stop();
        var index = Entries.SelectedIndex;
        generation++;
        busy = true;
        IsEnabled = false;
        Error.Text = "";
        try
        {
            var body = JsonSerializer.SerializeToElement(new { project_id = project.Project.Id, runtime_id = item.RuntimeId });
            var saved = await api().PostAsync<ExecutionView>("execution/retry-report", body);
            if (closed) return;
            list.ReportSaved(index, IsHistory && Filter == "pending");
            Entries.SelectedIndex = Math.Min(index, list.Items.Count - 1);
            if (Entries.SelectedItem is not null) Entries.ScrollIntoView(Entries.SelectedItem);
            ShowCounts();
            SavedPath.Text = (saved.Blocked ? "退出仍待核实，脱敏报告已保存：" : "脱敏报告已保存：") + saved.ReportPath;
        }
        catch (ApiException ex) when (ex.Code == "EXECUTION_REPORT_NOT_PENDING") { Error.Text = "该记录已更新，请刷新列表。"; }
        catch (ApiException ex) when (ex.Code == "EXECUTION_REPORT_WRITE_FAILED") { Error.Text = "请检查执行目录是否可写或已有同名文件，再重试保存。"; }
        catch (Exception ex) { Error.Text = FormWindow.Explain(ex); }
        finally
        {
            busy = false;
            IsEnabled = true;
            Older.IsEnabled = true;
            ResumePolling();
        }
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
