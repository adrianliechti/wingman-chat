package onedrive

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/adrianliechti/wingman-chat/pkg/store"
)

// This opt-in test creates its own app-folder child. Never resolve the user's
// normal backup folder, even when the test index does not exist yet.
func TestLiveOneDriveBackup(t *testing.T) {
	token := os.Getenv("WINGMAN_ONEDRIVE_TEST_TOKEN")
	if token == "" {
		t.Skip("requires a delegated Microsoft Graph app-folder token")
	}
	p, peer := New(), New()
	p.sweepInterval, peer.sweepInterval = 0, 0
	ctx := WithToken(context.Background(), token)
	var root, folder driveItem
	if err := p.jsonRequest(ctx, "GET", p.base+"/me/drive/special/approot", nil, &root); err != nil || root.ID == "" {
		t.Fatalf("open app folder: %v", err)
	}
	name := "wingman-test-" + newObject()
	t.Logf("creating temporary app folder %s", name)
	err := p.jsonRequest(ctx, "POST", p.base+"/me/drive/items/"+url.PathEscape(root.ID)+"/children", map[string]any{
		"name": name, "folder": map[string]any{}, "@microsoft.graph.conflictBehavior": "fail",
	}, &folder)
	if err != nil || folder.ID == "" || folder.Folder == nil || folder.ID == root.ID {
		t.Fatalf("create isolated folder: %v", err)
	}
	defer func() {
		p.cleanup.Wait()
		peer.cleanup.Wait()
		endpoint := p.base + "/me/drive/items/" + url.PathEscape(folder.ID)
		if err := peer.jsonRequest(ctx, "DELETE", endpoint, nil, nil); err != nil {
			t.Errorf("remove test folder %s: %v", name, err)
		} else if err := peer.jsonRequest(ctx, "GET", endpoint, nil, nil); !statusIs(err, 404) {
			t.Errorf("could not confirm removal of %s: %v", name, err)
		} else {
			t.Log("confirmed removal of temporary folder")
		}
	}()
	request := func() context.Context {
		return context.WithValue(ctx, sessionKey{}, &session{token: token, folder: folder.ID, drive: folder.ParentReference.DriveID})
	}

	// Model a backup that has been idle since these deletions.
	state := emptyIndex()
	state.DeletedFiles["expired-1234"] = time.Now().Add(-91 * 24 * time.Hour).UTC().Format(time.RFC3339)
	state.DeletedFiles["recent-12345"] = deletionTime()
	seed := request()
	if err := p.commit(seed, state, driveItem{}); err != nil {
		t.Fatal(err)
	}
	_, deleted, err := peer.ListFilesWithDeleted(request())
	if err != nil || !slices.Equal(deleted, []string{"recent-12345"}) {
		t.Fatalf("unexpected deletions: %v %v", deleted, err)
	}
	t.Log("only the recent deletion was listed")

	// Pause the first conditional index PUT while real lease renewals run.
	s, _ := sessionFrom(seed)
	var once sync.Once
	started, resume := make(chan struct{}), make(chan struct{})
	p.client = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method == "PUT" && strings.HasSuffix(r.URL.Path, "/items/"+s.control.ID+"/content") {
			once.Do(func() { close(started) })
			select {
			case <-r.Context().Done():
				return nil, r.Context().Err()
			case <-resume:
			}
		}
		return http.DefaultTransport.RoundTrip(r)
	})}
	finished := make(chan error, 1)
	go func() {
		_, err := p.PutObject(request(), store.FileObject, "first-12345", strings.NewReader("first"), "*")
		finished <- err
	}()
	select {
	case err := <-finished:
		t.Fatalf("write ended before pause: %v", err)
	case <-started:
	}
	t.Log("holding the first write past the original lease expiry")
	select {
	case err := <-finished:
		t.Fatalf("write ended during pause: %v", err)
	case <-time.After(p.leaseTTL + 2*time.Second):
	}
	peer.leaseWait = 5 * time.Second
	lease, err := peer.acquireLease(request())
	close(resume)
	firstErr := <-finished
	if err == nil {
		peer.releaseLease(request(), lease)
	}
	if !errors.Is(err, store.ErrBackupConflict) || firstErr != nil {
		t.Fatalf("contending lease: %v, first write: %v", err, firstErr)
	}
	if _, err := peer.PutObject(request(), store.FileObject, "second-1234", strings.NewReader("second"), "*"); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{"first-12345": "first", "second-1234": "second"} {
		r, _, err := New().GetObject(request(), store.FileObject, id)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(r)
		r.Close()
		if err != nil || string(data) != want {
			t.Fatalf("read back %s: %v", id, err)
		}
	}
	t.Log("both files read back from OneDrive")
}
