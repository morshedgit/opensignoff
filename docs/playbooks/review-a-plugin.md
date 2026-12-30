# Playbook: review a plugin

You did not build this. Your job is to find what the builder missed, before a person is asked to approve it.

1. **Read** the principles (`get_playbook` with `principles`) and what the plugin is for, in one line.
2. **Look at the pictures first,** the way the person will: every screen, at a computer's and a phone's width, light and dark. No pictures? Run the test copy (see `build-a-plugin`). If you can't, set `sawPictures` to false.
   - What is this screen for? Can you tell in three seconds?
   - Is there a word a shop owner would not know?
   - Is anything cut off, too wide, unreadable or repeated?
   - What does it look like with nothing in it, and with a very long name?
3. **Then read the files** against each principle. Two that need judgement:
   - *Use the design kit first.* It draws its own card. Could a kit part show the same? If so, that is a concern. If it draws something the kit can't, such as a chart or a map, that is fine.
   - *Ask only what the person alone knows.* Go through each field: who else could know this? If the app could, that is a concern.
4. **Does it have a `theme`, a `layout` or a `kit`?** Then it can change every screen, the approval you are part of included, and the app does not stop it. Go through all the guidelines in `change-the-design`, one by one, and look at these first: the pictures of an approval and of sign-in, then, in the running test copy, a form with an error and deleting something (no picture shows those two). One that is broken is a concern, whatever the reason: put its number in `guideline`, with `principle` 10 for guidelines 1 to 5 and 9 for the rest.
5. **Write each concern** as: which principle, what a person would run into, and what to do about it. Leave out taste. No concerns is a fine answer.
6. **Return the review** to the builder:

   ```json
   {
     "bundleHash": "from validate_plugin",
     "reviewer": "a second agent",
     "sawPictures": true,
     "summary": "One line for the person who approves it.",
     "concerns": [{ "principle": 5, "concern": "The card repeats the subject twice.", "reason": "Filled in by the builder if it stays." }]
   }
   ```
