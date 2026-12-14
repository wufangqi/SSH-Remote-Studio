'use strict';

globalThis.SRS_TAURI_CONTRACT = Object.freeze({
  "schemaVersion": 1,
  "app": {
    "productName": "SSH Remote Studio",
    "identifier": "com.sshremotestudio.tauri"
  },
  "commands": [
    {
      "name": "app_info",
      "domain": "app",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "contract_info",
      "domain": "app",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "window_state",
      "domain": "window",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "window_set_mini",
      "domain": "window",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "window_minimize",
      "domain": "window",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "window_toggle_maximize",
      "domain": "window",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "window_close",
      "domain": "window",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "ssh_connect",
      "domain": "session",
      "status": "implemented",
      "sensitiveInputs": [
        "password"
      ]
    },
    {
      "name": "session_connect",
      "domain": "session",
      "status": "implemented",
      "sensitiveInputs": [
        "password",
        "privateKey",
        "passphrase"
      ]
    },
    {
      "name": "session_status",
      "domain": "session",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "connections_list",
      "domain": "connection",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "connection_save",
      "domain": "connection",
      "status": "implemented",
      "sensitiveInputs": [
        "password",
        "privateKey",
        "passphrase"
      ]
    },
    {
      "name": "connection_delete",
      "domain": "connection",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "connection_set_restore_forwards",
      "domain": "connection",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "forwards_list",
      "domain": "forward",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "forwards_save",
      "domain": "forward",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "forward_start",
      "domain": "forward",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "settings_get",
      "domain": "settings",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "settings_set",
      "domain": "settings",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "ssh_config_preview",
      "domain": "connection",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "ssh_config_import",
      "domain": "connection",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "ssh_disconnect",
      "domain": "session",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "exec",
      "domain": "session",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "terminal_open",
      "domain": "session",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_terminal_open",
      "domain": "session",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "terminal_write",
      "domain": "session",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "terminal_resize",
      "domain": "session",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "terminal_close",
      "domain": "session",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "terminal_close_all",
      "domain": "session",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_list",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_realpath",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_stat",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_read",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_write",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_mkdir",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_rename",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_remove",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_home",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_list",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_stat",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_realpath",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_read",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_write",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_mkdir",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_rename",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_remove",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_upload_begin",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_upload_chunk",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_upload_finish",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_upload_abort",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_fs_download",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_upload_begin",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_upload_chunk",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_upload_finish",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_upload_abort",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "local_download_dir",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "sftp_download",
      "domain": "filesystem",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_snapshot",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_subscribe",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_settings_get",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_settings_set",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_add_remote",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_add_local_native",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_add_local_virtual",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_stage_local_begin",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": [
        "base64"
      ]
    },
    {
      "name": "transfer_stage_local_chunk",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": [
        "base64"
      ]
    },
    {
      "name": "transfer_stage_local_finish",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_stage_local_abort",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_plan_send",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_execute_send",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_cancel_job",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_cancel_batch",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_retry_fetch",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_remove_entry",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "transfer_clear",
      "domain": "transfer",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "tunnel_start",
      "domain": "forward",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "tunnel_stop",
      "domain": "forward",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "credential_set",
      "domain": "credential",
      "status": "implemented",
      "sensitiveInputs": [
        "value"
      ]
    },
    {
      "name": "credential_delete",
      "domain": "credential",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "credential_exists",
      "domain": "credential",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "approvals_list",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "approvals_decide",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_start",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_service_status",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_service_start",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_service_stop",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_tasks_list",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_task_log",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_task_events",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_task_cancel",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_task_delete",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_runtimes_list",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_runtimes_inventory",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_runtimes_probe",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_runtimes_probe_local",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_runtime_models",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_runtime_save",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_runtime_delete",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_profiles_list",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_profile_save",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    },
    {
      "name": "agent_profile_delete",
      "domain": "agent",
      "status": "implemented",
      "sensitiveInputs": []
    }
  ],
  "events": [
    {
      "name": "session:state",
      "status": "reserved"
    },
    {
      "name": "session:error",
      "status": "reserved"
    },
    {
      "name": "session:ready",
      "status": "reserved"
    },
    {
      "name": "session:reconnect",
      "status": "reserved"
    },
    {
      "name": "hostkey:new",
      "status": "reserved"
    },
    {
      "name": "hostkey:mismatch",
      "status": "reserved"
    },
    {
      "name": "forward:added",
      "status": "reserved"
    },
    {
      "name": "forward:removed",
      "status": "reserved"
    },
    {
      "name": "forward:error",
      "status": "reserved"
    },
    {
      "name": "forward:health",
      "status": "reserved"
    },
    {
      "name": "forward:changed",
      "status": "reserved"
    }
  ],
  "eventEnvelope": {
    "fields": [
      "name",
      "connectionId",
      "generation",
      "occurredAt",
      "payload"
    ],
    "generation": "monotonic per connection; zero only for app-wide events",
    "occurredAt": "UTC RFC3339 string"
  },
  "error": {
    "fields": [
      "code",
      "message",
      "details"
    ],
    "codes": [
      "validation",
      "not_found",
      "authentication",
      "host_key",
      "credential",
      "sftp",
      "ECONFLICT",
      "EEXIST",
      "ENOTEMPTY",
      "EISDIR",
      "ETOOLARGE",
      "ETREELIMIT",
      "EACCES",
      "ENOENT",
      "EINVAL",
      "ESIZE",
      "EIO",
      "exec",
      "terminal",
      "ETIMEDOUT",
      "forward",
      "cancelled",
      "internal",
      "localfs",
      "EQUOTA",
      "EBUSY",
      "interrupted",
      "agent"
    ],
    "details": "optional JSON object; must not contain passwords, private keys or credential values"
  },
  "credentialBoundary": {
    "rendererMayReadStoredValue": false,
    "rendererMayPersistPlaintext": false,
    "ephemeralPasswordInputAllowed": true,
    "storedCredentialLookupByReferenceOnly": true,
    "logsAndSnapshotsMustRedact": [
      "password",
      "privateKey",
      "credentialValue"
    ]
  },
  "lifecycle": {
    "connectionId": "opaque backend-issued string",
    "forwardId": "opaque backend-issued string",
    "generation": "required on all future session and forward events",
    "cancellation": "required on all future long-running operations"
  }
});
