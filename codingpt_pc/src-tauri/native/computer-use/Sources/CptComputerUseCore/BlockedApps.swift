/// 언제나 조작을 막는 앱 — 데몬 computer.js 의 BLOCKED 와 같은 목록(양쪽에서 막는다).
public enum BlockedApps {
    static let exact: Set<String> = [
        "com.1password.1password", "com.1password.safari", "com.bitwarden.desktop", "com.dashlane.dashlanephonefinal",
        "com.lastpass.lastpass", "com.nordsec.nordpass", "me.proton.pass.electron", "me.proton.pass.catalyst",
        "org.keepassxc.keepassxc", "com.apple.keychainaccess", "com.apple.passwords", "com.apple.systempreferences",
        "com.apple.securityagent", "com.apple.loginwindow", "com.apple.localauthentication.uiagent",
        "com.apple.usernotificationcenter", "com.apple.accessibility.universalaccessauthwarn", "com.apple.coreservices.uiagent",
        "com.apple.terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "net.kovidgoyal.kitty", "org.alacritty",
        "co.zeit.hyper", "com.github.wez.wezterm", "com.cmuxterm.app",
    ]
    static let prefixes = ["com.ghmate.codingpt", "dev.warp.", "com.agilebits.onepassword"]

    public static func contains(_ bundleId: String) -> Bool {
        let id = bundleId.lowercased()
        return exact.contains(id) || prefixes.contains { id.hasPrefix($0) }
    }
}
