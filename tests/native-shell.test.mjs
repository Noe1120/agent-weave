import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import test from "node:test";
test("native shell uses WPF with accessible project, conversation and task controls", () => {
  assert.ok(
    existsSync("packages/desktop/Team.csproj"),
    "native WPF project exists",
  );
  const project = readFileSync("packages/desktop/Team.csproj", "utf8");
  assert.match(project, /<UseWPF>true<\/UseWPF>/);
  assert.doesNotMatch(project, /WebView|Electron|CefSharp/i);
  const xaml = readFileSync("packages/desktop/MainWindow.xaml", "utf8");
  for (const id of [
    "ProjectList",
    "MessageInput",
    "Recipient",
    "SaveMessage",
    "TaskList",
    "NewProject",
    "Members",
    "Reconnect",
  ])
    assert.ok(
      xaml.includes('AutomationProperties.AutomationId="' + id + '"'),
      id + " accessible identifier",
    );
  assert.doesNotMatch(xaml, /WebBrowser|WebView|Frame\s+Source/);
});

test("member window provides a separate invitation and confirmed revocation", () => {
  const xaml = readFileSync("packages/desktop/MembersWindow.xaml", "utf8");
  const code = readFileSync("packages/desktop/MembersWindow.xaml.cs", "utf8");
  for (const action of ["InviteClick", "RevokeClick"])
    assert.ok(xaml.includes('Click="' + action + '"'));
  assert.match(code, /现有的任务授权立即失效，需要重新邀请/);
  assert.match(code, /MessageBoxResult.Cancel/);
  assert.match(code, /connections\/revoke/);
  assert.match(code, /Clipboard.SetText/);
});
