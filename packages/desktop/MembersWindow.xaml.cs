using System.Text.Json;
using System.Windows.Controls;
using System.Windows.Threading;
using System.Windows;
using System.Windows.Input;
using Team.Core;
namespace Team;

public partial class MembersWindow : Window
{
    readonly string project;
    readonly Func<IWorkspaceApi> api;
    readonly Func<Task> reconnect;
    PinnedClient[] clients = [];
    ILookup<string, Connection>? connections;
    bool busy;
    public MembersWindow(Window owner, string project, Func<IWorkspaceApi> api, Func<Task> reconnect) { InitializeComponent(); Owner = owner; this.project = project; this.api = api; this.reconnect = reconnect; Closing += (_, e) => { if (busy) e.Cancel = true; }; }
    async Task Run(Func<Task> action) { if (busy) return; busy = true; Feedback.Text = ""; try { await action(); } catch (Exception ex) { Feedback.Text = FormWindow.Explain(ex); } finally { busy = false; } }
    async Task Load()
    {
        var selected = (MemberList.SelectedItem as Member)?.Id; var snapshot = await api().GetAsync<ProjectSnapshot>("projects/" + project);
        // Connection state is a read-only owner view; if it cannot be read, members still show.
        connections = null;
        try { connections = (await api().GetAsync<Connection[]>("projects/" + project + "/connections")).ToLookup(c => c.MemberId); }
        catch (ApiException ex) { Feedback.Text = ex.UserMessage; }
        var members = snapshot.Members.Select(m => m with { ConnectionLine = connections is null ? "连接状态未知" : ConnectionStatus.For(m, connections[m.Id]) }).ToArray();
        // The pinned-install check hashes client binaries; a failure must not hide the members.
        try { clients = await api().GetAsync<PinnedClient[]>("clients"); ClientError.Text = ""; }
        catch (ApiException ex) { clients = []; ClientError.Text = ex.Code == "CLIENTS_CONFIG_INVALID" ? "本机客户端清单格式不对，已忽略。" : ex.UserMessage; }
        ClientList.ItemsSource = clients; ClientSection.Visibility = clients.Length == 0 && ClientError.Text == "" ? Visibility.Collapsed : Visibility.Visible;
        MemberList.ItemsSource = members;
        MemberList.SelectedItem = members.FirstOrDefault(x => x.Id == selected);
        Empty.Visibility = members.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        SelectionChanged(MemberList, null!);
    }
    async Task Saved() { try { await Load(); } catch (Exception ex) { Feedback.Text = "已保存，但刷新失败。\n" + FormWindow.Explain(ex); } }
    async void OnLoaded(object sender, RoutedEventArgs e) => await Run(Load);
    async void RefreshClick(object sender, RoutedEventArgs e) => await Run(Load);
    async void AddClick(object sender, RoutedEventArgs e) => await Edit(null);
    async void EditClick(object sender, RoutedEventArgs e) { if (MemberList.SelectedItem is Member m) await Edit(m); }
    void SelectionChanged(object sender, System.Windows.Controls.SelectionChangedEventArgs e)
    {
        var m = MemberList.SelectedItem as Member;
        EditButton.IsEnabled = StateButton.IsEnabled = m is not null;
        var current = m is null || connections is null ? null : ConnectionStatus.Current(m, connections[m.Id]);
        InviteButton.Content = current is null ? "邀请连接" : "重新邀请";
        InviteButton.IsEnabled = connections is not null && m?.State == "active" && clients.Any(c => c.Target == m.Client && c.Ready);
        InviteButton.ToolTip = InviteButton.IsEnabled ? null : "需要启用中的成员和与本机一致的固定客户端。";
        RevokeButton.IsEnabled = current?.State is "registered" or "pending";
        StateButton.Content = m?.State == "inactive" ? "启用" : "停用";
    }
    async void InviteClick(object sender, RoutedEventArgs e)
    {
        if (MemberList.SelectedItem is not Member member || connections is null) return;
        var current = ConnectionStatus.Current(member, connections[member.Id]);
        var prompt = "为「" + member.Name + "」生成一次性邀请码？10 分钟内有效，只能兑换一次。";
        if (current?.State is "pending" or "registered") prompt += "\n原连接及其任务授权会立即失效。";
        if (MessageBox.Show(this, prompt, "邀请连接", MessageBoxButton.OKCancel, MessageBoxImage.Question, MessageBoxResult.Cancel) != MessageBoxResult.OK) return;
        await Run(async () => {
            var id = Guid.NewGuid().ToString();
            object payload = current is null
                ? new { project_id = project, member_id = member.Id, expected_member_revision = member.Revision, action_id = id, use_pinned_installation = true }
                : new { project_id = project, connection_id = current.ConnectionId, expected_revision = current.Revision, expected_member_revision = member.Revision, action_id = id, use_pinned_installation = true };
            var invitation = await api().PostAsync<MemberInvitation>(current is null ? "connections/invite" : "connections/reinvite", JsonSerializer.SerializeToElement(payload, ApiClient.Json));
            try { ShowInvitation(invitation); } finally { await Saved(); }
        });
    }
    void ShowInvitation(MemberInvitation invitation)
    {
        var dialog = new Window { Owner = this, Title = "一次性邀请码", Width = 440, SizeToContent = SizeToContent.Height, WindowStartupLocation = WindowStartupLocation.CenterOwner, ShowInTaskbar = false };
        var panel = new StackPanel { Margin = new Thickness(20) };
        var code = new TextBox { Text = invitation.InvitationToken, IsReadOnly = true };
        var status = new TextBlock { Margin = new Thickness(0, 8, 0, 8) };
        var copy = new Button { Content = "复制邀请码", HorizontalAlignment = HorizontalAlignment.Right };
        copy.Click += (_, _) => { try { Clipboard.SetText(code.Text); } catch (System.Runtime.InteropServices.ExternalException) { code.Focus(); code.SelectAll(); } };
        panel.Children.Add(code); panel.Children.Add(status); panel.Children.Add(copy); dialog.Content = panel;
        var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
        void Refresh() {
            var left = invitation.InvitationExpiresAt - DateTimeOffset.UtcNow;
            if (left <= TimeSpan.Zero) { dialog.Close(); return; }
            status.Text = $"剩余 {left.Minutes} 分 {left.Seconds} 秒";
        }
        timer.Tick += (_, _) => Refresh(); dialog.Loaded += (_, _) => { timer.Start(); Refresh(); };
        dialog.Closed += (_, _) => { timer.Stop(); code.Clear(); };
        dialog.ShowDialog();
    }
    async void RevokeClick(object sender, RoutedEventArgs e)
    {
        if (MemberList.SelectedItem is not Member member || connections is null || ConnectionStatus.Current(member, connections[member.Id]) is not { } current) return;
        if (MessageBox.Show(this, $"撤销「{member.Name}」的连接？该连接现有的任务授权立即失效，需要重新邀请。", "撤销连接", MessageBoxButton.OKCancel, MessageBoxImage.Warning, MessageBoxResult.Cancel) != MessageBoxResult.OK) return;
        await Run(async () => {
            var payload = new { project_id = project, connection_id = current.ConnectionId, expected_revision = current.Revision, action_id = Guid.NewGuid().ToString() };
            await api().PostAsync<Connection>("connections/revoke", JsonSerializer.SerializeToElement(payload, ApiClient.Json));
            await Saved();
        });
    }
    void DoubleClick(object sender, MouseButtonEventArgs e) { if (MemberList.SelectedItem is Member) EditClick(sender, new()); }
    async Task Edit(Member? member)
    {
        await Run(async () =>
        {
            var form = new FormWindow(this, member is null ? "添加成员" : "编辑成员", api) { ReconnectSession = reconnect };
            var name = form.Text("名称", "MemberName", member?.Name ?? "", 60); var role = form.Text("职责", "MemberRole", member?.Role ?? "", 120);
            var client = member is null ? form.Choices("客户端", "MemberClient", [new("codex", "Codex"), new("claude_desktop", "Claude Desktop"), new("deepseek_harness", "DeepSeek Harness")], "codex") : null;
            if (member is not null)
            {
                form.Note(member.ClientName + " · " + member.Status);
                var pin = clients.FirstOrDefault(c => c.Target == member.Client);
                form.Detail(pin is null ? "本机尚未固定这个客户端" : pin.StateLine + " · " + pin.Detail);
            }
            var revision = member?.Revision;
            form.ReloadVersion = async () => { var data = await api().GetAsync<ProjectSnapshot>("projects/" + project); revision = data.Members.Single(x => x.Id == member!.Id).Revision; };
            object Payload() => member is null ? new { kind = "add_member", project_id = project, client = (client!.SelectedItem as Choice)!.Id, name = name.Text, role = role.Text } : new { kind = "update_member", project_id = project, member_id = member.Id, expected_revision = revision, name = name.Text, role = role.Text };
            if (form.Open(Payload) == true) await Saved();
        });
    }
    async void StateClick(object sender, RoutedEventArgs e)
    {
        if (MemberList.SelectedItem is not Member m) return;
        await Run(async () =>
        {
            var state = m.State == "active" ? "inactive" : "active";
            var form = new FormWindow(this, state == "inactive" ? "停用成员" : "启用成员", api) { ReconnectSession = reconnect }; form.Note(m.Name);
            if (state == "inactive") form.Warning("停用后，该成员现有的连接和任务授权会立即撤销，需重新邀请才能再次接入。");
            form.Confirm(state == "inactive" ? "停用" : "启用"); var revision = m.Revision;
            form.ReloadVersion = async () => { var data = await api().GetAsync<ProjectSnapshot>("projects/" + project); revision = data.Members.Single(x => x.Id == m.Id).Revision; };
            if (form.Open(() => new { kind = "set_member_state", project_id = project, member_id = m.Id, expected_revision = revision, state }) == true) await Saved();
        });
    }
}
