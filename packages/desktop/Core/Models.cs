namespace Team.Core;

public sealed record Project(string Id, string Name, string Description, string PublicChannelId, string Revision, string CreatedAt)
{
    public string Initial => string.IsNullOrWhiteSpace(Name) ? "#" : System.Globalization.StringInfo.GetNextTextElement(Name.Trim()).ToUpperInvariant();
    /// <summary>Only present in the project list; a single project read leaves these null.</summary>
    public string? LastMessage { get; init; }
    public string? LastActivityAt { get; init; }
    public string Preview => string.IsNullOrWhiteSpace(LastMessage) ? "暂无消息" : LastMessage.ReplaceLineEndings(" ");
    public string When
    {
        get
        {
            if (!DateTimeOffset.TryParse(LastActivityAt ?? CreatedAt, out var t)) return "";
            var local = t.ToLocalTime(); var now = DateTimeOffset.Now;
            return local.Date == now.Date ? local.ToString("HH:mm") : local.Date == now.Date.AddDays(-1) ? "昨天" : local.Year == now.Year ? local.ToString("M/d") : local.ToString("yyyy/M/d");
        }
    }
}
public sealed record Member(string Id, string ProjectId, string Client, string Name, string Role, string State, string Revision, string CreatedAt, string Connection)
{
    public string ClientName => Client switch { "codex" => "Codex", "claude_desktop" => "Claude Desktop", "deepseek_harness" => "DeepSeek Harness", _ => Client };
    /// <summary>Filled from the owner's connection list; falls back to the member state alone.</summary>
    public string? ConnectionLine { get; init; }
    public string Status => ConnectionLine ?? (State == "active" ? "未连接" : "已停用");
    public string Label => Name + (State == "inactive" ? "（已停用）" : "");
}
public sealed record Message(string Id, string ProjectId, string ChannelId, string Body, string Audience, string? RecipientId, string CreatedAt, string? RecipientName, string DeliveryState)
{
    public string Heading => Audience == "direct" ? "仅 " + RecipientName : "所有人";
    public string Time => DateTimeOffset.TryParse(CreatedAt, out var t) ? t.ToLocalTime().ToString("MM/dd HH:mm") : "";
}
public sealed record Draft(string Id, string ProjectId, string Title, string Description, string Acceptance, string? AssigneeId, string State, string Revision, string CreatedAt, string UpdatedAt)
{
    /// <summary>Latest owner decision for this task, display only.</summary>
    public string? RunLine { get; init; }
    public bool RunNeedsOwner { get; init; }
    public bool RunDone { get; init; }
    /// <summary>Display only, filled from the project's members; never sent to the service.</summary>
    public string? AssigneeName { get; init; }
    public string Status => State == "archived" ? "已归档" : "草稿";
}
public sealed record MessagePage(Message[] Items, [property: System.Text.Json.Serialization.JsonPropertyName("before")] string? NextBefore);
public sealed record SearchPage(Message[] Items, bool Truncated);
public sealed record Progress(int RegisteredMembers, int ConnectedMembers, int DraftTasks, int ArchivedTasks, bool ExecutionEnabled, int ModelCalls, string ObservedAt);
public sealed record ProjectSnapshot(Project Project, Member[] Members, Draft[] Tasks, MessagePage Messages, Progress Progress);
public sealed record Choice(string? Id, string Label) { public override string ToString() => Label; }
public sealed record AuthorizationExecution(string State, string TurnState, int? Tokens, bool ExitObserved, string? Fault);
/// <summary>The owner's single-task decision with its persisted receipt; never native output or credentials.</summary>
public sealed record TaskAuthorization(string RuntimeId, string TaskId, string ConnectionId, string Model, int SoftTokens, string ExpiresAt, string State, AuthorizationExecution? Execution, string? Outcome = null)
{
    /// <summary>Approved-but-unused and an unfinished run are things the owner may need to act on.</summary>
    public bool NeedsOwner => State == "approved" || Outcome is "failed" or "unknown" or "interrupted" || Execution?.State is "unknown" or "failed" or "disconnected" || Execution is { State: "closed", ExitObserved: false };
    public bool Done => Outcome is null or "finished" && Execution is { State: "closed", TurnState: "completed", ExitObserved: true, Fault: null };
    public string Line => Outcome switch
    {
        "unknown" => "退出状态未知",
        "interrupted" => "已退出，任务结果待核实",
        "failed" when Execution is not null => "执行失败",
        _ => ReceiptLine
    };
    string ReceiptLine => (State, Execution) switch
    {
        ("revoked", _) => "已撤销",
        ("expired", null) => "批准已过期，未执行",
        ("invalidated", null) => "批准已失效，未执行",
        ("approved", null) => "已批准，等待执行",
        (_, { State: "closed", ExitObserved: false }) => "退出状态未知",
        (_, { } e) when Done => "已完成" + Usage(e),
        (_, { State: "closed" } e) => "已结束" + Usage(e),
        (_, { State: "failed" }) => "执行失败",
        (_, { State: "disconnected" }) => "连接中断",
        (_, { State: "unknown" }) => "状态未知",
        _ => "已批准"
    };
    static string Usage(AuthorizationExecution e) => e.Tokens is { } t ? $" · {t:N0} tokens" : " · 用量未记录";
}
public sealed record ExecutionReads(bool Activated, int Reads, int Denied);
/// <summary>Execution for the selected task. Carries ids and a fingerprint, never a token.</summary>
public sealed record ExecutionView(string State, string? ProjectId, string? TaskId, string? MemberId, string? RuntimeId, string? ConfigurationFingerprint, string? Route, string? Model, string? ConnectionId, ExecutionReads? Reads, TaskAuthorization? Receipt, string? ReportPath = null, string? Target = null, string? ClientVersion = null, string? Phase = null, bool Stale = false, string? BlockingTaskId = null)
{
    public string ProfileLine
    {
        get
        {
            var client = Target switch { "deepseek_harness" => "DSH", "codex" or null => "Codex", _ => Target };
            var fingerprint = ConfigurationFingerprint is { Length: > 0 } fp ? fp[..Math.Min(fp.Length, 8)] : "未知";
            return $"{client} · {ClientVersion ?? "未记录版本"} · {Model ?? "未固定模型"} · 指纹 {fingerprint}\n路由 {Route ?? "未知"}";
        }
    }
    public bool Idle => State == "idle";
    public bool Blocked => State == "blocked";
    public bool Prepared => State == "prepared";
    public bool Started => State == "started";
    public bool Waiting => Phase is "queued" or "running";
    public string ReleaseCommand => Phase == "queued" ? "execution/cancel-queued" : "execution/release";
    public System.Text.Json.JsonElement ReleasePayload => Phase == "queued"
        ? System.Text.Json.JsonSerializer.SerializeToElement(new { project_id = ProjectId, runtime_id = RuntimeId })
        : System.Text.Json.JsonSerializer.SerializeToElement(new { runtime_id = RuntimeId });
    public string Step => Phase switch
    {
        _ when Blocked => BlockingTaskId == TaskId ? "上次执行的退出状态待核实" : "负责人的另一项执行退出状态待核实",
        "queued" => "已批准，正在排队",
        "report_pending" => "已保存摘要，报告文件待写入",
        "running" => "正在执行",
        "failed" => Receipt?.Execution is null ? "本次未启动，请释放后重新准备" : "执行失败",
        "unknown" => "退出状态未知，需核实",
        _ when Prepared && Stale => "任务或成员已变更，请先释放",
        _ => DecisionStep
    };
    string DecisionStep => (State, ConnectionId, Receipt) switch
    {
        ("idle", _, _) => "",
        ("prepared", null, _) => "已准备，下一步：邀请连接",
        ("prepared", _, _) => "已连接，下一步：批准并执行",
        ("started", _, { } r) => r.Line,
        _ => "执行中"
    };
}
public sealed record PinnedFile(string Path, string Sha256Prefix);
/// <summary>An owner-pinned install as the service checked it just now; never a credential.</summary>
public sealed record PinnedClient(string Target, string ClientVersion, string? Route, string? Model, PinnedFile[] Files, string State, string CheckedAt)
{
    public string Name => Target switch { "codex" => "Codex", "claude_desktop" => "Claude Desktop", "deepseek_harness" => "DeepSeek Harness", _ => Target };
    public string StateLine => State switch
    {
        "pinned_match" => "已固定，与本机一致",
        "changed" => "本机程序已变，需重新固定",
        "missing" => "本机找不到已固定的程序",
        "unsafe_path" => "路径不安全，已拒绝",
        _ => "状态未知"
    };
    public bool Ready => State == "pinned_match";
    public string Detail => ClientVersion + (Model is null ? "" : " · " + Model);
}
/// <summary>Owner view of one connection registration. Never carries a credential.</summary>
public sealed record Connection(string ConnectionId, string ProjectId, string MemberId, string Target, string Revision, string State, string Reason, string? ReplacesConnectionId, string? ReplacedByConnectionId, string ConfigurationFingerprint, string CreatedAt, string ExpiresAt, string InvitationExpiresAt, string RuntimeState, string Qualification, string? RuntimeId = null);
public sealed record MemberInvitation(string InvitationToken, DateTimeOffset InvitationExpiresAt);
public static class ConnectionStatus
{
    /// <summary>
    /// The member's connection line. A registration is not a live session, so
    /// "registered" never reads as connected; replaced entries are history.
    /// </summary>
    public static Connection? Current(Member member, IEnumerable<Connection> all) =>
        all.Where(c => c.MemberId == member.Id && c.ProjectId == member.ProjectId && c.ReplacedByConnectionId is null && c.RuntimeId is null)
            .OrderByDescending(c => c.CreatedAt, StringComparer.Ordinal).FirstOrDefault();
    public static string For(Member member, IEnumerable<Connection> all)
    {
        if (member.State != "active") return "已停用";
        var current = Current(member, all);
        return current?.State switch
        {
            null => "未邀请",
            "pending" => "已邀请，待兑换",
            "registered" => "已登记，未在线",
            "expired" => current.Reason == "INVITATION_EXPIRED" ? "邀请已过期" : "登记已过期",
            "revoked" => "已撤销",
            "invalidated" => current.Reason switch
            {
                "MEMBER_CHANGED" => "成员已改动，需重新邀请",
                "SIGNING_KEY_CHANGED" => "本机密钥已变，需重新邀请",
                _ => "需重新邀请"
            },
            _ => "状态未知"
        };
    }
}
public sealed class MessageInput { public string Body { get; set; } = ""; public string? RecipientId { get; set; } public CommandAttempt? Pending { get; set; } }

