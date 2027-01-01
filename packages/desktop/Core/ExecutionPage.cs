using System.Collections.ObjectModel;

namespace Team.Core;

public sealed record ExecutionPage(ExecutionItem[] Items, string? Before);

public sealed class ExecutionList
{
    public ObservableCollection<ExecutionItem> Items { get; } = [];
    public string? Before { get; private set; }
    public bool IsEmpty => Items.Count == 0 && Before is null;

    public string Path(string project, bool history, string query, string filter, bool append)
    {
        var path = $"projects/{project}/executions";
        if (!history) return path;
        path += "?history=1";
        if (!string.IsNullOrWhiteSpace(query)) path += "&q=" + Uri.EscapeDataString(query.Trim());
        if (filter.Length > 0) path += "&filter=" + Uri.EscapeDataString(filter);
        if (append && Before is not null) path += "&before=" + Uri.EscapeDataString(Before);
        return path;
    }

    public void Clear()
    {
        Items.Clear();
        Before = null;
    }

    public void Apply(ExecutionPage page, bool append)
    {
        if (!append) Clear();
        foreach (var item in page.Items) Items.Add(item);
        Before = page.Before;
    }

    public void ReportSaved(int index, bool pendingOnly)
    {
        var item = Items[index];
        if (item.Report is not { CanRetry: true } report) return;
        if (pendingOnly) Items.RemoveAt(index);
        else Items[index] = item with { Report = report with { CanRetry = false, FileSaved = true } };
    }
}

public sealed record ExecutionItem(string RuntimeId, string TaskId, string Title, string Member,
    string Target, string Phase, int? QueuePosition, long? DurationMs, long? PreparedAt, ReleaseSummary? Report)
{
    public bool CanCancel => Phase == "queued" && QueuePosition > 0;
    public bool CanRetryReport => Report is { CanRetry: true, FileSaved: false } && Phase switch
    {
        "unknown" => !Report.ReleaseCompleted,
        "finished" or "failed" or "cancelled" or "interrupted" or "released" => Report.ReleaseCompleted,
        _ => false
    };
    public string Status => Phase switch
    {
        "prepared" => "已准备",
        "invited" => "待批准",
        "queued" when CanCancel => $"排队第 {QueuePosition} 位",
        "queued" => "正在取消",
        "running" => "运行中",
        "finished" => "已完成",
        "failed" => "执行失败",
        "cancelled" => "已取消",
        "interrupted" => "结果待核实",
        "released" => "已释放",
        _ => "退出待核实"
    };
    public string When => PreparedAt is long ms
        ? DateTimeOffset.FromUnixTimeMilliseconds(ms).ToLocalTime().ToString("yyyy/MM/dd HH:mm:ss") : "—";
    public string Duration => DurationMs is long ms ? TimeSpan.FromSeconds(ms / 1000).ToString("c") : "—";
    public string Client => Target switch { "codex" => "Codex", "deepseek_harness" => "DSH", _ => Target };
}

public sealed record ReleaseSummary(string Decision, int TaskReads, long? Tokens, bool? ExitObserved,
    bool? ReplyMatches, bool ReleaseCompleted, bool? FileSaved = null, bool CanRetry = false)
{
    public string Detail
    {
        get
        {
            var decision = Decision switch
            {
                "none" => "未批准", "consumed" => "批准已使用", "revoked" => "批准已撤销",
                "expired" => "批准已过期", "invalidated" => "批准已失效", _ => "批准状态未知"
            };
            var usage = Tokens is long count ? $"{count:N0} tokens" : "用量未知";
            var reply = ReplyMatches switch { true => "回复匹配", false => "回复不匹配", _ => "回复未知" };
            var exit = ExitObserved == true ? "已观察到退出" : "退出未知";
            var release = ReleaseCompleted ? "已释放" : "释放未完成";
            var file = FileSaved switch { true => "文件已保存", false => "文件未确认", _ => "文件状态未知" };
            return $"{decision} · 读取 {TaskReads} 次 · {usage} · {reply} · {exit} · {release} · {file}";
        }
    }
}
