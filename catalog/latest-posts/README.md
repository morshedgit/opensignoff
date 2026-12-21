# Latest Posts

The newest posts of your website's feed (RSS, Atom or JSON Feed), as a list automation emails can show. An email template holds a section such as `{{#list.latest-posts.posts}}<p><a href="{{item.url}}">{{item.title}}</a></p>{{/list.latest-posts.posts}}`, and the automation names the list once in its flow, `"lists": { "latest-posts.posts": { "count": 3 } }`. opensignoff calls this plugin when each email goes (with a short cache), so a new post needs no new approval; changing the list, the count or the section's markup does. Each post gives `title` (plain text), `url` and `image` (https addresses on the feed's own address; an image is empty when the post has none, so put `<img src="{{item.image}}">` in a section only when every post of your feed has one). A page that is not a feed (your site answering with an HTML page) fails the read, and emails keep the posts from the last good read (up to 7 days). It reads at most 2 MiB of the feed and its first 100 posts.

**Your website's address.** This catalog version may read only `example.com` and `www.example.com`. Before installing, have your AI client make your own version with your website's host in `http.allowedHosts` (the install card shows it for your consent), then set the feed's address on the Feed page.

## Permissions
- `http.read`: reads your website's feed, only on the hosts in `http.allowedHosts`, through opensignoff's gateway (no other host, no redirect followed).

## What it sends or publishes
Nothing. It only reads your website's feed; the automations that show its posts are approved on their own.

## Settings
The feed's https address, on the Feed page.
