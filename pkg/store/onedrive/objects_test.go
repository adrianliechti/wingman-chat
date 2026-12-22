package onedrive

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/adrianliechti/wingman-chat/pkg/store"
)

func TestObjectNamespacesStayIndependent(t *testing.T) {
	p, _ := newTestProvider(t)
	const id = "shared-1234"
	for _, kind := range []store.ObjectKind{store.FileObject, store.BlobObject} {
		content := "workspace"
		if kind == store.BlobObject {
			content = "attachment"
		}
		if _, err := p.PutObject(testSession(), kind, id, strings.NewReader(content), "*"); err != nil {
			t.Fatal(err)
		}
	}
	for _, kind := range []store.ObjectKind{store.FileObject, store.BlobObject} {
		reader, etag, err := p.GetObject(testSession(), kind, id)
		got := string(readAll(t, reader, err))
		want := "workspace"
		if kind == store.BlobObject {
			want = "attachment"
		}
		if got != want || etag == "" {
			t.Fatalf("kind %d: %q, etag %q", kind, got, etag)
		}
		if _, err := p.PutObject(testSession(), kind, id, strings.NewReader("stale"), "wrong"); !errors.Is(err, store.ErrObjectConflict) {
			t.Fatalf("kind %d: stale write: %v", kind, err)
		}
	}
	if err := p.DeleteObject(testSession(), store.FileObject, id, ""); err != nil {
		t.Fatal(err)
	}
	files, err := p.ListFiles(testSession())
	if err != nil || len(files) != 0 {
		t.Fatalf("deleted file still listed: %v %v", files, err)
	}
	reader, _, err := p.GetObject(testSession(), store.BlobObject, id)
	if got := string(readAll(t, reader, err)); got != "attachment" {
		t.Fatalf("file deletion changed blob: %q", got)
	}
	if exists, err := p.BlobExists(testSession(), id); err != nil || !exists {
		t.Fatalf("blob missing: %v", err)
	}
}

func TestInvalidObjectKindIsRejected(t *testing.T) {
	p, _ := newTestProvider(t)
	for _, kind := range []store.ObjectKind{0, 255} {
		reader, _, err := p.GetObject(testSession(), kind, "object-1234")
		if reader != nil || !errors.Is(err, store.ErrInvalidID) {
			t.Fatalf("read kind %d: %v", kind, err)
		}
		if _, err := p.PutObject(testSession(), kind, "object-1234", strings.NewReader("data"), ""); !errors.Is(err, store.ErrInvalidID) {
			t.Fatalf("write kind %d: %v", kind, err)
		}
		if err := p.DeleteObject(testSession(), kind, "object-1234", ""); !errors.Is(err, store.ErrInvalidID) {
			t.Fatalf("delete kind %d: %v", kind, err)
		}
	}
}

func TestPutFilesPublishesBatchInOneIndexCommit(t *testing.T) {
	p, graph := newTestProvider(t)
	if _, err := p.PutObject(testSession(), store.FileObject, "existing-1234", strings.NewReader("old"), "*"); err != nil {
		t.Fatal(err)
	}
	before := graph.NextRevision
	files, err := p.ListFiles(testSession())
	if err != nil || len(files) != 1 {
		t.Fatalf("setup: %v %v", files, err)
	}
	writes := []store.FileWrite{
		{ID: "existing-1234", Body: strings.NewReader("new"), IfMatch: files[0].ETag},
		{ID: "created-12345", Body: strings.NewReader("created"), IfMatch: "*"},
	}
	etags, err := p.PutFiles(testSession(), writes)
	if err != nil || len(etags) != 2 {
		t.Fatalf("batch: %v %v", etags, err)
	}
	// Two object uploads plus a single leased index commit.
	if writes := graph.NextRevision - before; writes != 4 {
		t.Fatalf("batch made %d Graph writes, want 4", writes)
	}
	reader, etag, err := p.GetObject(testSession(), store.FileObject, "existing-1234")
	if got := string(readAll(t, reader, err)); got != "new" || etag != etags[0] {
		t.Fatalf("replaced file: %q %q", got, etag)
	}
	// The replaced object is reclaimed; index plus two live objects remain.
	p.cleanup.Wait()
	if objects := len(graph.Folders["backup"]); objects != 3 {
		t.Fatalf("%d stored objects, want 3", objects)
	}

	_, err = p.PutFiles(testSession(), []store.FileWrite{
		{ID: "another-12345", Body: strings.NewReader("x"), IfMatch: "*"},
		{ID: "created-12345", Body: strings.NewReader("y"), IfMatch: "*"},
	})
	if !errors.Is(err, store.ErrObjectConflict) {
		t.Fatalf("conflicting batch: %v", err)
	}
	if _, _, err := p.GetObject(testSession(), store.FileObject, "another-12345"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("conflicting batch published a file: %v", err)
	}
	if objects := len(graph.Folders["backup"]); objects != 3 {
		t.Fatalf("conflicting batch left %d objects", objects)
	}
}

func TestDeleteFilesCommitsOnceAndKeepsChangedFiles(t *testing.T) {
	p, graph := newTestProvider(t)
	etags, err := p.PutFiles(testSession(), []store.FileWrite{
		{ID: "first-123456", Body: strings.NewReader("1"), IfMatch: "*"},
		{ID: "second-12345", Body: strings.NewReader("2"), IfMatch: "*"},
		{ID: "changed-1234", Body: strings.NewReader("3"), IfMatch: "*"},
	})
	if err != nil {
		t.Fatal(err)
	}
	before := graph.NextRevision
	deleted, err := p.DeleteFiles(testSession(), []store.FileDelete{
		{ID: "first-123456", IfMatch: etags[0]},
		{ID: "second-12345"},
		{ID: "changed-1234", IfMatch: "stale"},
		{ID: "missing-1234", IfMatch: "gone"},
	})
	if err != nil || !slices.Equal(deleted, []bool{true, true, false, true}) {
		t.Fatalf("deleted: %v %v", deleted, err)
	}
	// One index commit plus its lease.
	if writes := graph.NextRevision - before; writes != 2 {
		t.Fatalf("batch delete made %d Graph writes, want 2", writes)
	}
	files, err := p.ListFiles(testSession())
	if err != nil || len(files) != 1 || files[0].ID != "changed-1234" {
		t.Fatalf("remaining files: %+v %v", files, err)
	}
	listDeleted := func() []string {
		_, deleted, err := p.ListFilesWithDeleted(testSession())
		if err != nil {
			t.Fatal(err)
		}
		return deleted
	}
	if deleted := listDeleted(); !slices.Equal(deleted, []string{"first-123456", "second-12345"}) {
		t.Fatalf("recorded deletions: %v", deleted)
	}
	p.cleanup.Wait()
	if n := dataObjects(graph); n != 1 {
		t.Fatalf("%d data objects remain, want 1", n)
	}
	if _, err := p.DeleteFiles(testSession(), []store.FileDelete{{ID: "first-123456"}, {ID: "first-123456"}}); !errors.Is(err, store.ErrInvalidID) {
		t.Fatalf("duplicate IDs: %v", err)
	}
	if _, err := p.PutObject(testSession(), store.FileObject, "first-123456", strings.NewReader("recreated"), "*"); err != nil {
		t.Fatal(err)
	}
	if deleted := listDeleted(); !slices.Equal(deleted, []string{"second-12345"}) {
		t.Fatalf("recreated file still recorded as deleted: %v", deleted)
	}
}

func TestDeletedFilesExpire(t *testing.T) {
	p, _ := newTestProvider(t)
	ctx := testSession()
	state, err := p.load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	state.DeletedFiles["expired-1234"] = time.Now().Add(-deletedFileRetention - time.Hour).UTC().Format(time.RFC3339)
	state.DeletedFiles["legacy-12345"] = "etag"
	state.DeletedFiles["recent-12345"] = deletionTime()
	if err := p.save(ctx, state); err != nil {
		t.Fatal(err)
	}
	_, deleted, err := p.ListFilesWithDeleted(testSession())
	if err != nil || !slices.Equal(deleted, []string{"recent-12345"}) {
		t.Fatalf("retained deletions: %v %v", deleted, err)
	}
}

func TestDeletedFilesExpireWithoutAnotherWrite(t *testing.T) {
	p, _ := newTestProvider(t)
	ctx := testSession()
	state, err := p.load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// Seed a previously saved index as it would look after 91 idle days.
	state.DeletedFiles["expired-1234"] = time.Now().Add(-91 * 24 * time.Hour).UTC().Format(time.RFC3339)
	state.DeletedFiles["recent-12345"] = deletionTime()
	if err := p.commit(ctx, state, driveItem{}); err != nil {
		t.Fatal(err)
	}
	_, deleted, err := p.ListFilesWithDeleted(testSession())
	if err != nil || !slices.Equal(deleted, []string{"recent-12345"}) {
		t.Fatalf("listed expired deletions: %v %v", deleted, err)
	}
}
