package onedrive

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"net/http"
	"net/url"
	"time"

	"github.com/adrianliechti/wingman-chat/pkg/store"
)

// OneDrive can accept concurrent writes that carry the same If-Match ETag, but
// an exclusive create is atomic. Replicas hold this lease while committing the index.
const leaseName = "index.lock"

func (p *Provider) withIndexLease(ctx context.Context, commit func(context.Context) error) error {
	lease, err := p.acquireLease(ctx)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(p.leaseTTL / 3)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-stop:
				return
			case <-ticker.C:
				endpoint := p.base + "/me/drive/items/" + url.PathEscape(lease.ID) + "/content"
				next, err := p.writeLease(ctx, endpoint, "If-Match", lease.ETag)
				if err != nil || next.ID != lease.ID {
					// The index PUT may have reached Graph. A definite conflict
					// would let the caller discard potentially published objects.
					cancel(errors.New("OneDrive backup: lost index lease during commit"))
					return
				}
				lease = next
			}
		}
	}()
	err = commit(ctx)
	close(stop)
	<-done
	if cause := context.Cause(ctx); cause != nil {
		// Leave an interrupted write's lease to expire.
		return cause
	}
	p.releaseLease(ctx, lease)
	return err
}

// Bound acquisition and renewal (including retries) so the previous lease
// still has time left to cancel the index PUT if Graph stops responding.
func (p *Provider) writeLease(ctx context.Context, endpoint, condition, etag string) (driveItem, error) {
	ctx, cancel := context.WithTimeout(ctx, p.leaseTTL/4)
	defer cancel()
	body, _ := json.Marshal(map[string]string{"owner": newObject()})
	headers := http.Header{"Content-Type": {"application/json"}, condition: {etag}}
	res, err := p.request(ctx, "PUT", endpoint, bytes.NewReader(body), headers, true)
	if err != nil {
		return driveItem{}, err
	}
	defer res.Body.Close()
	var lease driveItem
	if err := json.NewDecoder(res.Body).Decode(&lease); err != nil || lease.ID == "" || lease.ETag == "" {
		return driveItem{}, errors.New("OneDrive backup: invalid index lease response")
	}
	return lease, nil
}

func (p *Provider) acquireLease(ctx context.Context) (driveItem, error) {
	endpoint, err := p.objectURL(ctx, leaseName)
	if err != nil {
		return driveItem{}, err
	}
	deadline := time.Now().Add(p.leaseWait)
	delay := 20 * time.Millisecond
	for {
		lease, err := p.writeLease(ctx, endpoint+":/content?%40microsoft.graph.conflictBehavior=fail", "If-None-Match", "*")
		if err == nil {
			return lease, nil
		}
		if !statusIs(err, http.StatusConflict) && !statusIs(err, http.StatusPreconditionFailed) {
			return driveItem{}, err
		}
		if time.Now().After(deadline) {
			return driveItem{}, store.ErrBackupConflict
		}
		var held driveItem
		err = p.jsonRequest(ctx, "GET", endpoint, nil, &held)
		if statusIs(err, http.StatusNotFound) {
			continue
		}
		if err != nil {
			return driveItem{}, err
		}
		if held.ID == "" || held.ETag == "" {
			return driveItem{}, errors.New("OneDrive backup: missing index lease identity or ETag")
		}
		if !held.Modified.IsZero() && time.Since(held.Modified) > p.leaseTTL {
			p.releaseLease(ctx, held)
			continue
		}
		timer := time.NewTimer(delay + rand.N(delay))
		select {
		case <-ctx.Done():
			timer.Stop()
			return driveItem{}, ctx.Err()
		case <-timer.C:
		}
		delay = min(2*delay, 500*time.Millisecond)
	}
}

// Deleting by ID and ETag never removes a lease another replica took since.
func (p *Provider) releaseLease(ctx context.Context, lease driveItem) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	res, err := p.request(ctx, "DELETE", p.base+"/me/drive/items/"+url.PathEscape(lease.ID), nil, http.Header{"If-Match": {lease.ETag}}, true)
	if err == nil {
		res.Body.Close()
	}
}
