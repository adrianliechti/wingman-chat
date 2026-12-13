package config

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestHiddenModelReplacementsReachBrowserConfig(t *testing.T) {
	previous, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(previous); err != nil {
			t.Fatal(err)
		}
	})
	if err := os.WriteFile("models.yaml", []byte(`
- id: current
  hidden: true
  replaces:
    - legacy
    - older
`), 0600); err != nil {
		t.Fatal(err)
	}
	var cfg Config
	loadConfigFiles(&cfg)
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var browser struct {
		Models []struct {
			ID       string   `json:"id"`
			Hidden   bool     `json:"hidden"`
			Replaces []string `json:"replaces"`
		} `json:"models"`
	}
	if err := json.Unmarshal(data, &browser); err != nil {
		t.Fatal(err)
	}
	if len(browser.Models) != 1 || browser.Models[0].ID != "current" || !browser.Models[0].Hidden ||
		!reflect.DeepEqual(browser.Models[0].Replaces, []string{"legacy", "older"}) {
		t.Fatalf("unexpected browser config: %s", data)
	}
}

func TestLoadYAMLCompatibility(t *testing.T) {
	filename := t.TempDir() + "/tools.yaml"
	if err := os.WriteFile(filename, []byte(`
- &defaults
  id: base
  headers:
    X-Tenant: "0123"
- <<: *defaults
  id: inherited
  url: https://mcp.example.test/api
  futureSetting: ignored
`), 0600); err != nil {
		t.Fatal(err)
	}
	var tools []Tool
	loadYAML(filename, &tools)
	want := []Tool{
		{ID: "base", Headers: map[string]string{"X-Tenant": "0123"}},
		{ID: "inherited", URL: "https://mcp.example.test/api", Headers: map[string]string{"X-Tenant": "0123"}},
	}
	if !reflect.DeepEqual(tools, want) {
		t.Fatalf("YAML aliases or quoted strings changed: got %#v, want %#v", tools, want)
	}
}

func TestDriveAuthEnvironmentExpansion(t *testing.T) {
	previous, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(previous); err != nil {
			t.Fatal(err)
		}
	})

	const secret = "secret: # 'quoted' \"double\" \\path\n$DRIVE_TEST_CLIENT_ID ${DRIVE_TEST_TENANT}"
	t.Setenv("DRIVE_TEST_TENANT", "example-tenant")
	t.Setenv("DRIVE_TEST_CLIENT_ID", "example-client")
	t.Setenv("DRIVE_TEST_CLIENT_SECRET", secret)
	t.Setenv("DRIVE_TEST_SCOPE", "https://graph.microsoft.com/.default")
	t.Setenv("DRIVE_TEST_EMPTY", "")
	// Register cleanup before unsetting the variable to make this independent
	// of the environment running the tests.
	t.Setenv("DRIVE_TEST_UNSET", "")
	if err := os.Unsetenv("DRIVE_TEST_UNSET"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("drives.yaml", []byte(`
- id: expanded
  type: onedrive
  auth:
    issuer: https://login.microsoftonline.com/${DRIVE_TEST_TENANT}/v2.0
    client_id: $DRIVE_TEST_CLIENT_ID
    client_secret: '${DRIVE_TEST_CLIENT_SECRET}'
    scope: ${DRIVE_TEST_SCOPE}
- id: literal
  type: sharepoint
  auth:
    issuer: https://login.microsoftonline.com/literal/v2.0
    client_id: literal-client
    client_secret: literal-secret
    scope: https://graph.microsoft.com/.default
- id: missing
  type: onedrive
  auth:
    issuer: ${DRIVE_TEST_UNSET}
    client_id: $DRIVE_TEST_UNSET
    client_secret: ${DRIVE_TEST_EMPTY}
- id: local
  path: /data
`), 0600); err != nil {
		t.Fatal(err)
	}

	cfg := Load()
	want := []Drive{
		{ID: "expanded", Type: "onedrive", Auth: &DriveAuth{
			Issuer:       "https://login.microsoftonline.com/example-tenant/v2.0",
			ClientID:     "example-client",
			ClientSecret: secret,
			Scope:        "https://graph.microsoft.com/.default",
		}},
		{ID: "literal", Type: "sharepoint", Auth: &DriveAuth{
			Issuer:       "https://login.microsoftonline.com/literal/v2.0",
			ClientID:     "literal-client",
			ClientSecret: "literal-secret",
			Scope:        "https://graph.microsoft.com/.default",
		}},
		{ID: "missing", Type: "onedrive", Auth: &DriveAuth{}},
		{ID: "local", Path: "/data"},
	}
	if !reflect.DeepEqual(cfg.Drives, want) {
		t.Fatalf("drives = %#v, want %#v", cfg.Drives, want)
	}

	data, err := json.Marshal(cfg.Drives)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != `[{"id":"expanded"},{"id":"literal"},{"id":"missing"},{"id":"local"}]` {
		t.Fatalf("unexpected browser drive config: %s", data)
	}
}

func TestLoadAccountLinks(t *testing.T) {
	previous, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(previous); err != nil {
			t.Fatal(err)
		}
	})

	tests := []struct {
		name string
		yaml string
		want Config
	}{
		{
			name: "arbitrary links retain their order and metadata",
			yaml: `
- title: Docs
  url: https://example.com/docs
  icon: docs
- title: Community
  description: Talk to the team
  url: https://example.com/community
  icon: community
- url: https://example.com/other
`,
			want: Config{Links: []Link{
				{Title: "Docs", URL: "https://example.com/docs", Icon: "docs"},
				{Title: "Community", Description: "Talk to the team", URL: "https://example.com/community", Icon: "community"},
				{URL: "https://example.com/other"},
			}},
		},
		{
			name: "existing deployments retain support and cost",
			yaml: `
support:
  title: Learning Hub
  description: Guides to get started
  url: https://example.com/support
cost:
  url: https://example.com/cost
`,
			want: Config{
				Support: &Link{Title: "Learning Hub", Description: "Guides to get started", URL: "https://example.com/support"},
				Cost:    &Link{URL: "https://example.com/cost"},
			},
		},
		{name: "empty list", yaml: "[]", want: Config{Links: []Link{}}},
		{name: "invalid YAML does not expose partial links", yaml: "- url: https://example.com\n  icon: [", want: Config{}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if err := os.WriteFile("links.yaml", []byte(tt.yaml), 0600); err != nil {
				t.Fatal(err)
			}
			var cfg Config
			loadLinks(&cfg)
			if !reflect.DeepEqual(cfg, tt.want) {
				t.Errorf("config = %#v, want %#v", cfg, tt.want)
			}
		})
	}
}

func TestMCPConfigReachesBrowserWithoutLegacyApproval(t *testing.T) {
	previous, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(previous); err != nil {
			t.Fatal(err)
		}
	})
	t.Setenv("BRIDGE_URL", "http://localhost:4242/")
	if err := os.WriteFile("tools.yaml", []byte(`
- id: managed
  approval:
    mode: delegated
- id: direct
  approval:
    mode: individual
  url: https://mcp.example.test/api
  headers:
    X-Tenant: example
- id: explicit-none
  approval:
    mode: none
- id: implicit-none
  needsApproval: true
`), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := Load()
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var browser struct {
		Tools  []Tool     `json:"tools"`
		Bridge *Companion `json:"bridge"`
	}
	if err := json.Unmarshal(data, &browser); err != nil {
		t.Fatal(err)
	}
	if len(browser.Tools) != 4 || browser.Tools[0].URL != "" || browser.Tools[1].Headers["X-Tenant"] != "example" {
		t.Fatalf("tools.yaml lost MCP fields: %s", data)
	}
	wantIDs := []string{"managed", "direct", "explicit-none", "implicit-none"}
	for i, id := range wantIDs {
		if browser.Tools[i].ID != id {
			t.Fatalf("tools.yaml lost MCP server %s: %s", id, data)
		}
	}
	if strings.Contains(string(data), `"approval"`) || strings.Contains(string(data), `"needsApproval"`) {
		t.Fatalf("browser config includes legacy approval settings: %s", data)
	}
	if browser.Bridge == nil || browser.Bridge.URL != "http://localhost:4242/" {
		t.Fatalf("BRIDGE_URL changed its browser configuration contract: %s", data)
	}
}

func TestChatClassificationIDsReachBrowser(t *testing.T) {
	previous, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(previous); err != nil {
			t.Fatal(err)
		}
	})
	if err := os.WriteFile("chat.yaml", []byte(`
categories:
  - id: writing
    name: Writing
risks:
  - id: hr_decision
    name: HR decision
`), 0600); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(Load())
	if err != nil {
		t.Fatal(err)
	}
	var browser struct {
		Chat struct {
			Categories []struct{ ID string } `json:"categories"`
			Risks      []struct{ ID string } `json:"risks"`
		} `json:"chat"`
	}
	if err := json.Unmarshal(data, &browser); err != nil {
		t.Fatal(err)
	}
	if len(browser.Chat.Categories) != 1 || browser.Chat.Categories[0].ID != "writing" || len(browser.Chat.Risks) != 1 || browser.Chat.Risks[0].ID != "hr_decision" {
		t.Fatalf("chat.yaml lost category or risk IDs: %s", data)
	}
}

func TestChatAnnouncementReachesBrowserConfig(t *testing.T) {
	filename := t.TempDir() + "/chat.yaml"
	if err := os.WriteFile(filename, []byte(`
announcement:
  title: Help shape Wingman
  images:
    clock: |
      <svg xmlns="http://www.w3.org/2000/svg"/>
  action:
    label: Take the survey
    url: https://example.com/survey
  text: |
    Help shape **Wingman**. [Give feedback](https://example.com/survey)

    Try attaching a file.
`), 0600); err != nil {
		t.Fatal(err)
	}
	var cfg Config
	loadYAMLPtr(filename, &cfg.Chat)
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var browser struct {
		Chat struct {
			Announcement struct {
				Text   string            `json:"text"`
				Title  string            `json:"title"`
				Images map[string]string `json:"images"`
				Action struct {
					Label string `json:"label"`
					URL   string `json:"url"`
				} `json:"action"`
			} `json:"announcement"`
		} `json:"chat"`
	}
	if err := json.Unmarshal(data, &browser); err != nil {
		t.Fatal(err)
	}
	want := "Help shape **Wingman**. [Give feedback](https://example.com/survey)\n\nTry attaching a file.\n"
	if browser.Chat.Announcement.Text != want {
		t.Fatalf("chat.yaml lost the announcement: %s", data)
	}
	if browser.Chat.Announcement.Images["clock"] != "<svg xmlns=\"http://www.w3.org/2000/svg\"/>\n" {
		t.Fatalf("chat.yaml lost the announcement images: %s", data)
	}
	if browser.Chat.Announcement.Title != "Help shape Wingman" {
		t.Fatalf("chat.yaml lost the announcement title: %s", data)
	}
	if browser.Chat.Announcement.Action.Label != "Take the survey" || browser.Chat.Announcement.Action.URL != "https://example.com/survey" {
		t.Fatalf("chat.yaml lost the announcement action: %s", data)
	}
}

func TestTelemetryNameReachesBrowserConfig(t *testing.T) {
	for _, test := range []struct {
		name, enabled, service string
		want                   *Telemetry
	}{
		{name: "default", enabled: "true", want: &Telemetry{}},
		{name: "override", enabled: "true", service: "acme-assistant", want: &Telemetry{Name: "acme-assistant"}},
		{name: "name alone does not enable", service: "acme-assistant"},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("TELEMETRY_ENABLED", test.enabled)
			t.Setenv("TELEMETRY_NAME", test.service)

			var cfg Config
			applyEnvOverrides(&cfg)

			if !reflect.DeepEqual(cfg.Telemetry, test.want) {
				t.Fatalf("telemetry = %+v, want %+v", cfg.Telemetry, test.want)
			}
		})
	}
}

func TestModelFeatureVariablesOnlyChooseDefaults(t *testing.T) {
	for _, key := range []string{"TTS_ENABLED", "STT_ENABLED", "VOICE_ENABLED", "VISION_ENABLED", "RENDERER_ENABLED", "MEMORY_ENABLED"} {
		t.Setenv(key, "true")
	}
	for _, key := range []string{"TTS_MODEL", "STT_MODEL", "VOICE_MODEL", "VOICE_TRANSCRIBER", "RENDERER_DISCLAIMER", "RENDERER_ELICITATION", "REPOSITORY_EMBEDDER"} {
		t.Setenv(key, "")
	}
	t.Setenv("RENDERER_MODEL", "studio")

	var cfg Config
	applyEnvOverrides(&cfg)

	// The catalog decides availability, so the old switches add nothing.
	if cfg.TTS != nil || cfg.STT != nil || cfg.Voice != nil || cfg.Vision != nil || cfg.Repository != nil {
		t.Fatalf("enable flags created sections: %+v", cfg)
	}
	if cfg.Renderer == nil || cfg.Renderer.Model != "studio" || cfg.Renderer.Elicitation {
		t.Fatalf("renderer = %+v, want only the studio default", cfg.Renderer)
	}

	t.Setenv("RENDERER_ELICITATION", "true")
	t.Setenv("VOICE_TRANSCRIBER", "live")
	applyEnvOverrides(&cfg)
	if !cfg.Renderer.Elicitation || cfg.Renderer.Model != "studio" || cfg.Voice == nil || cfg.Voice.Transcriber != "live" {
		t.Fatalf("settings were not applied: renderer %+v, voice %+v", cfg.Renderer, cfg.Voice)
	}
}

func TestBackupProviderConfiguration(t *testing.T) {
	previous, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(previous); err != nil {
			t.Fatal(err)
		}
	})
	t.Setenv("BACKUP_TEST_CLIENT_SECRET", "backup-secret")
	if err := os.WriteFile("backup.yaml", []byte("provider: onedrive\nuploads: 3\npath: /data/locks\nauth:\n  issuer: https://login.test/tenant\n  client_id: app\n  client_secret: ${BACKUP_TEST_CLIENT_SECRET}\n  scope: Files.ReadWrite.AppFolder\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BACKUP_PROVIDER", "")
	t.Setenv("BACKUP_DIRECT_UPLOAD_KEY", "private-direct-upload-key")
	t.Setenv("BACKUP_UPLOADS", "")
	t.Setenv("STORE_ENABLED", "")
	cfg := Load()
	if cfg.Backup == nil || cfg.Backup.Provider != "onedrive" || cfg.Backup.Uploads != 3 {
		t.Fatalf("config: %+v", cfg)
	}
	wantAuth := &DriveAuth{Issuer: "https://login.test/tenant", ClientID: "app", ClientSecret: "backup-secret", Scope: "Files.ReadWrite.AppFolder"}
	if !reflect.DeepEqual(cfg.Backup.Auth, wantAuth) {
		t.Fatalf("auth = %+v, want %+v", cfg.Backup.Auth, wantAuth)
	}
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var browser struct {
		Backup *Backup `json:"backup"`
	}
	if err := json.Unmarshal(data, &browser); err != nil {
		t.Fatal(err)
	}
	if browser.Backup == nil || browser.Backup.Provider != cfg.Backup.Provider || !browser.Backup.DirectUpload {
		t.Fatalf("browser: %s", data)
	}
	if strings.Contains(string(data), "/data/locks") || strings.Contains(string(data), "private-direct-upload-key") || strings.Contains(string(data), "uploads") || strings.Contains(string(data), "backup-secret") || strings.Contains(string(data), "login.test") {
		t.Fatal("private backup configuration exposed")
	}
	t.Setenv("BACKUP_PROVIDER", "local")
	t.Setenv("BACKUP_UPLOADS", "8")
	cfg = Load()
	if cfg.Backup.Provider != "local" || cfg.Backup.DirectUpload || cfg.Backup.Uploads != 8 {
		t.Fatalf("environment override: %+v", cfg)
	}
}

func TestBackupDirectUploadKeyFromFile(t *testing.T) {
	previous, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(previous); err != nil {
			t.Fatal(err)
		}
	})
	if err := os.WriteFile("backup.yaml", []byte("provider: onedrive\ndirect_upload_key: ${BACKUP_TEST_DIRECT_KEY}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BACKUP_PROVIDER", "")
	t.Setenv("BACKUP_UPLOADS", "")
	t.Setenv("BACKUP_TEST_DIRECT_KEY", "file-key")
	t.Setenv("BACKUP_DIRECT_UPLOAD_KEY", "")
	if cfg := Load(); cfg.Backup.DirectUploadKey != "file-key" || !cfg.Backup.DirectUpload {
		t.Fatalf("file key: %+v", cfg.Backup)
	}
	t.Setenv("BACKUP_DIRECT_UPLOAD_KEY", "env-key")
	if cfg := Load(); cfg.Backup.DirectUploadKey != "env-key" {
		t.Fatalf("environment key should take precedence: %+v", cfg.Backup)
	}
	t.Setenv("BACKUP_PROVIDER", "local")
	if cfg := Load(); cfg.Backup.DirectUploadKey != "" || cfg.Backup.DirectUpload {
		t.Fatalf("local provider kept direct uploads: %+v", cfg.Backup)
	}
}
