"""Check a published Pereplet release, then send a single data-only FCM hint."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import sys
import time

REPO = 'aleksandreev2/readerlb-web'
PAGES = 'aleksandreev2.github.io'
TAG = re.compile(r'v[0-9]{1,9}(?:\.[0-9]{1,9}){2}(?:-(?:alpha|beta|rc)\.[0-9]{1,9})?')
FEED_LIMIT = 16 * 1024


class Blocked(Exception):
    pass


class Pending(Blocked):
    """Only the public, read-only Pages checks may retry."""


def require(ok, message):
    if not ok:
        raise Blocked(message)


def request(host, path, limit, token=None, message=None):
    # Fixed HTTPS hosts, explicit per-host credentials, no automatic redirects.
    headers = {'User-Agent':'Pereplet-release', 'Cache-Control':'no-cache',
               'Accept-Encoding':'identity'}
    if token:
        headers['Authorization'] = 'Bearer '+token
    body = None
    if message is not None:
        body = json.dumps(message).encode()
        headers['Content-Type'] = 'application/json'
    conn = http.client.HTTPSConnection(host,timeout=15)
    try:
        conn.request('POST' if body else 'GET',path,body=body,headers=headers)
        response = conn.getresponse()
        if host == PAGES and response.status in (404,502,503,504):
            raise Pending('GitHub Pages is not ready')
        require(response.status==200, f'{host} returned HTTP {response.status}')
        payload = response.read(limit + 1)
        require(len(payload)<=limit, f'Oversized response from {host}')
        return payload
    except (OSError, http.client.HTTPException) as error:
        if host == PAGES:
            raise Pending('GitHub Pages connection failed') from error
        raise Blocked(f'Request to {host} failed. No automatic retry.') from error
    finally:
        conn.close()


def decode(data):
    try:
        result = json.loads(data.decode('utf-8'))
    except (ValueError,RecursionError) as error:
        raise Blocked('Invalid JSON response') from error
    require(type(result) is dict, 'Expected a JSON object')
    return result


def validate_feed(raw, tag):
    require(len(raw)<=FEED_LIMIT, 'Feed too large')
    feed = decode(raw)
    require(feed.get('version')==tag[1:], 'Tag must match the current version')
    for field,limit in [('code',2147483647),('size',64*1024*1024)]:
        require(type(feed.get(field)) is int and 0<feed[field]<=limit, 'Invalid '+field)
    require(type(feed.get('sha256')) is str and re.fullmatch('[0-9a-f]{64}',feed['sha256']),
            'Invalid digest')
    notes = feed.get('notes')
    require(type(notes) is list and 1<=len(notes)<=12 and
            all(type(s) is str and s.strip() and s.isprintable() and len(s)<=180
                for s in notes), 'Invalid release notes')
    return feed


def wait_for_pages(feed, apk, attempts):
    for attempt in range(attempts):
        try:
            live = decode(request(PAGES,'/readerlb-web/update.json',FEED_LIMIT))
            # Python compares 12.0 == 12, but the Android parser rejects 12.0.
            if live!=feed or type(live.get('code')) is not int or type(live.get('size')) is not int:
                if type(live.get('code')) is int and live['code']<feed['code']:
                    raise Pending('Pages still serves a previous version')
                raise Blocked('Published feed differs from this release')
            data = request(PAGES,'/readerlb-web/downloads/'+apk,feed['size'])
            require(len(data)==feed['size'] and hashlib.sha256(data).hexdigest()==feed['sha256'],
                    'Pages APK size or digest does not match the release')
            return
        except Pending as error:
            if attempt+1>=attempts:
                raise
            print(f'{error}. Waiting 15 seconds.',flush=True)
            time.sleep(15)


def run(mode, env, event, raw):
    require(mode in ('check','send'), 'Expected check or send')
    require(env['GITHUB_REPOSITORY']==REPO and event['repository']['full_name']==REPO,
            'Wrong repository')
    sha = env['GITHUB_SHA']
    require(re.fullmatch('[a-f0-9]{40}',sha), 'Invalid commit')
    manual = env['GITHUB_EVENT_NAME']=='workflow_dispatch'
    if manual:
        require(mode=='check' and env['GITHUB_REF']=='refs/heads/main',
                'Manual dispatch can only check main')
        tag = event['inputs']['tag']
    else:
        require(env['GITHUB_EVENT_NAME']=='release' and event['action']=='published'
                and event['release']['draft'] is False, 'Not a published release')
        tag = event['release']['tag_name']
        require(env['GITHUB_REF']=='refs/tags/'+tag, 'Unexpected ref')
    require(TAG.fullmatch(tag), 'Invalid release tag')
    feed = validate_feed(raw,tag)
    apk = 'Pereplet-'+feed['version']+'.apk'
    if mode=='send':
        require(env.get('FCM_ENABLED')=='true' and env['GITHUB_RUN_ATTEMPT']=='1',
                'Push disabled or rerun')
        project = env.get('FCM_PROJECT_ID','')
        require(re.fullmatch(r'[a-z][a-z0-9-]{4,28}[a-z0-9]',project), 'Invalid project ID')
        require(env.get('FCM_ACCESS_TOKEN'), 'Missing short-lived FCM token')

    def github(path):
        return decode(request('api.github.com','/repos/'+REPO+path,1024*1024,
                              token=env['GH_READ_TOKEN']))

    def current():
        head = github('/git/ref/heads/main')['object']
        target = github('/git/ref/tags/'+tag)['object']
        require(head['type']=='commit' and head['sha']==sha, 'Superseded main commit')
        # A manual dry run can validate the last published APK after a workflow-only commit.
        require(target['type']=='commit' and (manual or target['sha']==sha), 'Unexpected release tag')
        release = github('/releases/tags/'+tag)
        require(release['tag_name']==tag and release['draft'] is False and release['published_at']
                and (manual or release['id']==event['release']['id']), 'Release withdrawn or replaced')
        matches = [a for a in release['assets'] if a['name']==apk]
        require(len(matches)==1 and matches[0]['state']=='uploaded'
                and matches[0]['size']==feed['size']
                and matches[0].get('digest')=='sha256:'+feed['sha256'],
                'GitHub release asset differs from the current APK')

    current()
    wait_for_pages(feed,apk,12 if mode=='check' else 1)
    if mode=='check':
        print(f'{tag} is available on GitHub Releases and Pages. No message sent.')
        return
    # Fail closed if this release workflow has already run for the commit.
    # "Re-run jobs" retains the original run ID and is blocked separately.
    runs = github('/actions/workflows/release-fcm.yml/runs?event=release&head_sha='+sha+'&per_page=2')
    require(runs.get('total_count')==1 and
            [str(r['id']) for r in runs['workflow_runs']]==[env['GITHUB_RUN_ID']],
            'Duplicate or unverifiable workflow run')
    current()
    message = {'topic':'pereplet-releases',
               'data':{'type':'release','code':str(feed['code'])},
               'android':{'priority':'NORMAL','collapse_key':'pereplet-releases','ttl':'86400s'}}
    # FCM send is non-idempotent. Never retry, including on a lost response.
    response = decode(request('fcm.googleapis.com',f'/v1/projects/{project}/messages:send',
                              FEED_LIMIT,env['FCM_ACCESS_TOKEN'],{'message':message}))
    require(response.get('name'), 'FCM did not acknowledge the request')
    print(f'FCM accepted the release hint for code {feed["code"]}.')


if __name__=='__main__':
    try:
        run(sys.argv[1],os.environ,decode(Path(os.environ['GITHUB_EVENT_PATH']).read_bytes()),
            Path('update.json').read_bytes())
    except Blocked as error:
        sys.exit(str(error))
    except (IndexError,KeyError,TypeError,ValueError,OSError):
        sys.exit('Invalid workflow inputs or missing files')
