pub fn set_auto_start(enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        const KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        const VALUE: &str = "SSHRemoteStudioTauri";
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
    #[cfg(not(windows))]
    {
        if enabled {
            Err("Auto-start is not implemented on this platform".into())
        } else {
            Ok(())
        }
    }
}
