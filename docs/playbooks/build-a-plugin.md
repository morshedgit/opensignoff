# Playbook: build or change a plugin

1. **Read** `get_playbook` with `principles`, then `get_contract`. If the plugin exists, start from its files (`get_plugin`), never from memory.
2. **Say the plan** in two or three lines before you build: what people will see, which menu area it goes in, and what it asks for.
3. **Build it with pictures.** If you can run commands, use the test copy: a real copy of the app on your own machine with made-up people and data, already signed in. Nothing in it is real, and it sends nothing.

   ```
   git clone https://github.com/morshedgit/opensignoff && cd opensignoff
   npm ci && npm run build
   node scripts/sandbox.ts <your plugin's folder> --shots shots
   ```

   It installs your plugin with the plugins it needs. Each time you save a file it installs it again and takes new pictures: computer, phone and dark. Errors are at `http://127.0.0.1:4100/sandbox`. Put example items in `tests/examples.json`, with one very long name. Look at every picture and fix what you see before you go on.

   If you can't run commands, use `validate_plugin` and `preview_plugin`. They check that it works, not how it looks. Say so in the review.
   For the catalog, a plugin must work as shipped: install it unchanged, do what its description says, and look. What differs between businesses is asked for in the app, never edited in the files.
4. **Get it reviewed by someone who did not build it.** Start a second agent with `get_playbook` `review-a-plugin`, the plugin's files and the pictures. If you can't start one, do the review yourself in a fresh pass and say that you did.
5. **Fix what the review found.** For anything you leave, write one line on why.
6. **Ask for approval** with `request_install` or `request_upgrade`, with the `review`. Its `bundleHash` comes from `validate_plugin`, so any change after the review needs a new one. An open concern doesn't stop you: the person sees it on the approval and decides.
