-- Who wrote what in a shared vault (T-641, C2): the name a person goes by across Parachute Cloud.
--
-- users.display_name: what the person calls themself (1 to 40 characters you can see, cleaned as an invite's names
-- are; NULL = none given). Set only by the person, PUT /account/display-name. Shown beside the owner's writes in a
-- vault they share when that vault's own invites carry no name (`vault_invites.from_name`, the name the owner gave
-- themself for that one vault, wins there and only there). A member's name on a vault stays the one the owner gave
-- them (`vault_members.name`). Shown, never checked: nothing decides access by it.
--
-- Additive: one nullable column. An older worker never reads it.
ALTER TABLE users ADD COLUMN display_name TEXT;
