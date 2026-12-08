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
const (
	leaseName = "index.lock"
	// A replica that died while holding the lease blocks commits this long.
	leaseTTL = 2 * time.Minute
)

func (p *Provider) acquireLease(ctx context.Context) (func(), error) {
	endpoint, err := p.objectURL(ctx, leaseName)
	if err != nil {
		return nil, err
	}
	body, _ := json.Marshal(map[string]string{"owner": newObject()})
	headers := http.Header{"Content-Type": {"application/json"}, "If-None-Match": {"*"}}
	deadline := time.Now().Add(p.leaseWait)
	delay := 20 * time.Millisecond
	for {
		res, err := p.request(ctx, "PUT", endpoint+":/content?%40microsoft.graph.conflictBehavior=fail", bytes.NewReader(body), headers, true)
		if err == nil {
			var lease driveItem
			err = json.NewDecoder(res.Body).Decode(&lease)
			res.Body.Close()
			if err != nil || lease.ID == "" {
				return nil, errors.New("OneDrive backup: invalid index lease response")
			}
			return func() { p.releaseLease(ctx, lease) }, nil
		}
		if !statusIs(err, http.StatusConflict) && !statusIs(err, http.StatusPreconditionFailed) {
			return nil, err
		}
		if time.Now().After(deadline) {
			return nil, store.ErrBackupConflict
		}
		var held driveItem
		err = p.jsonRequest(ctx, "GET", endpoint, nil, &held)
		if statusIs(err, http.StatusNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if !held.Modified.IsZero() && time.Since(held.Modified) > leaseTTL {
			p.releaseLease(ctx, held)
			continue
		}
		timer := time.NewTimer(delay + rand.N(delay))
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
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
