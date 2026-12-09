pub fn set_auto_start(enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        const KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        const VALUE: &str = "SSHRemoteStudio";
        if enabled {
            let executable = std::env::current_exe()
                .map_err(|error| format!("Could not resolve executable: {error}"))?;
            let command = format!("\"{}\"", executable.display());
            let status = std::process::Command::new("reg")
                .args([
                    "add", KEY, "/v", VALUE, "/t", "REG_SZ", "/d", &command, "/f",
                ])
                .status()
                .map_err(|error| format!("Could not update auto-start: {error}"))?;
            if !status.success() {
                return Err("Windows rejected the auto-start registry update".into());
            }
        } else {
            let status = std::process::Command::new("reg")
                .args(["delete", KEY, "/v", VALUE, "/f"])
                .status()
                .map_err(|error| format!("Could not remove auto-start: {error}"))?;
            // Deleting an already absent value is an idempotent success.
            if !status.success() {
                let output = std::process::Command::new("reg")
                    .args(["query", KEY, "/v", VALUE])
                    .output()
                    .map_err(|error| format!("Could not verify auto-start removal: {error}"))?;
                if output.status.success() {
                    return Err("Could not remove the existing auto-start registry value".into());
                }
            }
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        macos::set(enabled)
    }
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    {
        linux::set(enabled)
    }
    #[cfg(all(target_os = "linux", target_env = "ohos"))]
    {
        // HarmonyOS would otherwise take the Linux XDG autostart path, which
        // writes into a directory the HAP cannot use.
        if enabled {
            Err("Auto-start is not implemented on HarmonyOS yet".into())
        } else {
            Ok(())
        }
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        if enabled {
            Err("Auto-start is not implemented on this platform".into())
        } else {
            Ok(())
        }
    }
}

/// XML-escape a value embedded in a LaunchAgent plist. A path containing `&`
/// or `<` must not break the property list, and quotes/apostrophes are escaped
/// as well so the same helper is safe in attribute position.
#[cfg(any(test, target_os = "macos"))]
fn xml_escape(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            _ => escaped.push(character),
        }
    }
    escaped
}

#[cfg(target_os = "macos")]
mod macos {
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Output};

    const LABEL: &str = "com.sshremotestudio.tauri.autostart";

    pub(super) fn set(enabled: bool) -> Result<(), String> {
        if enabled {
            enable()
        } else {
            disable()
        }
    }

    fn home_dir() -> Result<PathBuf, String> {
        std::env::var_os("HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| "Could not resolve the home directory for auto-start".into())
    }

    fn plist_path() -> Result<PathBuf, String> {
        Ok(home_dir()?
            .join("Library")
            .join("LaunchAgents")
            .join(format!("{LABEL}.plist")))
    }

    fn current_exe() -> Result<PathBuf, String> {
        let executable = std::env::current_exe()
            .map_err(|error| format!("Could not resolve executable: {error}"))?;
        let display = executable.to_string_lossy();
        if display.contains("/AppTranslocation/") {
            return Err(
                "Auto-start is unavailable while macOS runs the app from App Translocation; move SSH Remote Studio to /Applications and try again"
                    .into(),
            );
        }
        Ok(executable)
    }

    pub(super) fn plist_contents(executable: &Path) -> String {
        let executable = super::xml_escape(&executable.to_string_lossy());
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
             <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
             <plist version=\"1.0\">\n\
             <dict>\n\
               <key>Label</key>\n\
               <string>{LABEL}</string>\n\
               <key>ProgramArguments</key>\n\
               <array>\n\
                 <string>{executable}</string>\n\
               </array>\n\
               <key>RunAtLoad</key>\n\
               <true/>\n\
             </dict>\n\
             </plist>\n"
        )
    }

    fn write_atomically(path: &Path, contents: &str) -> Result<(), String> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(|error| {
                format!(
                    "Could not create LaunchAgents directory {}: {error}",
                    dir.display()
                )
            })?;
        }
        let tmp = path.with_extension("plist.tmp");
        let result = (|| -> Result<(), String> {
            let mut file = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(&tmp)
                .map_err(|error| {
                    format!("Could not write LaunchAgent {}: {error}", tmp.display())
                })?;
            file.write_all(contents.as_bytes())
                .and_then(|_| file.sync_all())
                .map_err(|error| {
                    format!("Could not write LaunchAgent {}: {error}", tmp.display())
                })?;
            drop(file);
            fs::rename(&tmp, path).map_err(|error| {
                format!("Could not install LaunchAgent {}: {error}", path.display())
            })
        })();
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }

    fn launchctl(args: &[&str]) -> Result<Output, String> {
        Command::new("launchctl")
            .args(args)
            .output()
            .map_err(|error| format!("Could not run launchctl: {error}"))
    }

    fn user_id() -> Result<String, String> {
        let output = Command::new("id")
            .arg("-u")
            .output()
            .map_err(|error| format!("Could not resolve the current user id: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "Could not resolve the current user id: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        let uid = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if uid.is_empty() {
            return Err("Could not resolve the current user id: id -u returned nothing".into());
        }
        Ok(uid)
    }

    fn bootout(domain: &str, target: &str) -> Result<(), String> {
        // An absent (or already booted-out) job is success: disabling twice and
        // enabling over an existing registration both stay idempotent.
        let label_target = format!("{domain}/{LABEL}");
        let _ = launchctl(&["bootout", label_target.as_str()])?;
        let _ = launchctl(&["bootout", domain, target])?;
        Ok(())
    }

    fn enable() -> Result<(), String> {
        let executable = current_exe()?;
        let path = plist_path()?;
        write_atomically(&path, &plist_contents(&executable))?;
        let domain = format!("gui/{}", user_id()?);
        let target = path.to_string_lossy();
        let target = target.as_ref();
        bootout(&domain, target)?;
        let mut output = launchctl(&["bootstrap", domain.as_str(), target])?;
        if !output.status.success() {
            // launchctl can report the job as already registered for the
            // session even after a bootout race; retry once after a forced
            // bootout before surfacing the error.
            bootout(&domain, target)?;
            output = launchctl(&["bootstrap", domain.as_str(), target])?;
        }
        if !output.status.success() {
            return Err(format!(
                "launchctl could not bootstrap the auto-start agent: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(())
    }

    fn disable() -> Result<(), String> {
        let path = plist_path()?;
        let domain = format!("gui/{}", user_id()?);
        let target = path.to_string_lossy();
        bootout(&domain, target.as_ref())?;
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!(
                "Could not remove LaunchAgent {}: {error}",
                path.display()
            )),
        }
    }
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
mod linux {
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::path::{Path, PathBuf};

    const DESKTOP_FILE: &str = "com.sshremotestudio.tauri.desktop";

    pub(super) fn set(enabled: bool) -> Result<(), String> {
        if enabled {
            enable()
        } else {
            disable()
        }
    }

    fn desktop_path() -> Result<PathBuf, String> {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .filter(|value| !value.is_empty())
                    .map(|home| PathBuf::from(home).join(".config"))
            })
            .ok_or_else(|| {
                "Could not resolve XDG_CONFIG_HOME or the home directory for auto-start".to_string()
            })?;
        Ok(base.join("autostart").join(DESKTOP_FILE))
    }

    /// Quote one Exec argument according to the Desktop Entry specification:
    /// backslash, backtick, dollar and double quote are escaped inside double
    /// quotes, and a literal percent becomes `%%` because `%` starts a field
    /// code.
    pub(super) fn desktop_exec(executable: &str) -> String {
        let mut exec = String::with_capacity(executable.len() + 2);
        exec.push('"');
        for character in executable.chars() {
            match character {
                '\\' => exec.push_str("\\\\"),
                '"' => exec.push_str("\\\""),
                '`' => exec.push_str("\\`"),
                '$' => exec.push_str("\\$"),
                '%' => exec.push_str("%%"),
                _ => exec.push(character),
            }
        }
        exec.push('"');
        exec
    }

    pub(super) fn desktop_contents(executable: &str) -> String {
        format!(
            "[Desktop Entry]\n\
             Type=Application\n\
             Version=1.0\n\
             Name=SSH Remote Studio\n\
             Comment=SSH tunnel workspace\n\
             Exec={}\n\
             Terminal=false\n\
             X-GNOME-Autostart-enabled=true\n",
            desktop_exec(executable)
        )
    }

    fn executable() -> Result<PathBuf, String> {
        // An AppImage runs from a temporary mount; the AppImage file itself is
        // the durable path that the next login can start.
        if let Some(appimage) = std::env::var_os("APPIMAGE").filter(|value| !value.is_empty()) {
            return Ok(PathBuf::from(appimage));
        }
        std::env::current_exe().map_err(|error| format!("Could not resolve executable: {error}"))
    }

    fn write_atomically(path: &Path, contents: &str) -> Result<(), String> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(|error| {
                format!(
                    "Could not create autostart directory {}: {error}",
                    dir.display()
                )
            })?;
        }
        let tmp = path.with_extension("desktop.tmp");
        let result = (|| -> Result<(), String> {
            let mut file = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(&tmp)
                .map_err(|error| {
                    format!("Could not write autostart entry {}: {error}", tmp.display())
                })?;
            file.write_all(contents.as_bytes())
                .and_then(|_| file.sync_all())
                .map_err(|error| {
                    format!("Could not write autostart entry {}: {error}", tmp.display())
                })?;
            drop(file);
            fs::rename(&tmp, path).map_err(|error| {
                format!(
                    "Could not install autostart entry {}: {error}",
                    path.display()
                )
            })
        })();
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }

    fn enable() -> Result<(), String> {
        let path = desktop_path()?;
        let executable = executable()?;
        write_atomically(&path, &desktop_contents(&executable.to_string_lossy()))
    }

    fn disable() -> Result<(), String> {
        let path = desktop_path()?;
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!(
                "Could not remove autostart entry {}: {error}",
                path.display()
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xml_escape_protects_plist_values() {
        assert_eq!(
            xml_escape("/Applications/SSH & Studio/<x>\"quoted\"'s".trim()),
            "/Applications/SSH &amp; Studio/&lt;x&gt;&quot;quoted&quot;&apos;s"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn launch_agent_runs_at_load_without_keepalive() {
        let plist = macos::plist_contents(std::path::Path::new(
            "/Applications/SSH & Studio.app/Contents/MacOS/ssh-remote-studio",
        ));
        assert!(plist.contains("<string>com.sshremotestudio.tauri.autostart</string>"));
        assert!(plist.contains("/Applications/SSH &amp; Studio.app"));
        assert!(plist.contains("<key>RunAtLoad</key>"));
        assert!(plist.contains("<true/>"));
        assert!(!plist.contains("KeepAlive"));
    }

    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    #[test]
    fn desktop_exec_quotes_arguments_and_escapes_percent() {
        assert_eq!(
            linux::desktop_exec("/opt/SSH Studio/ssh-remote-studio"),
            "\"/opt/SSH Studio/ssh-remote-studio\""
        );
        assert_eq!(
            linux::desktop_exec("/opt/a\"b`c$d\\e%f"),
            "\"/opt/a\\\"b\\`c\\$d\\\\e%%f\""
        );
        let entry = linux::desktop_contents("/opt/SSH Studio/ssh-remote-studio");
        assert!(entry.contains("Exec=\"/opt/SSH Studio/ssh-remote-studio\""));
        assert!(entry.contains("Type=Application"));
        assert!(entry.contains("X-GNOME-Autostart-enabled=true"));
    }
}
