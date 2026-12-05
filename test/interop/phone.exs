# The phone's side of the interop check, run in a portal checkout:
#
#     MIX_ENV=test mix run --no-start <omp-portal>/test/interop/phone.exs <dir>
#
# <dir> holds the pairing code the TS host printed (code.txt) and the stand-in
# omp's state (FAKE_OMP_DIR). Portal's own client, Portal.Collab.MacDirectory,
# pairs with the TS host through a local relay and does what a phone does:
# list, register a push token, resume a saved session, start a new one. Each
# step must come back as the phone expects. Exits 1 at the first failure.

{:ok, _} = Application.ensure_all_started([:crypto, :ssl, :websockex])

alias Portal.Collab.Directory
alias Portal.Collab.Link
alias Portal.Collab.MacDirectory

[dir] = System.argv()

# Portal keeps what a phone saves (session links among it) in its secure store, which
# for host runs is the portal checkout's tmp/secure_store: this check's goes in <dir>,
# removed with it, so the portal checkout and its own tests never see it.
Application.put_env(:mob_secure_store, :dir, Path.join(dir, "secure_store"))

defmodule Interop do
  def fail!(text) do
    IO.puts(:stderr, "FAIL: " <> text)
    System.halt(1)
  end

  def ok(text), do: IO.puts("ok: " <> text)

  # Waits for `path` to hold `text`: the stand-in omp writes it once it runs.
  def file_has(path, text, what) do
    Enum.find_value(1..100, fn _ ->
      if File.exists?(path) and File.read!(path) =~ text, do: true, else: Process.sleep(100) && nil
    end) || fail!(what)
  end

  # The next listing that passes `check`, within `ms`.
  def listing(room, check, what, ms \\ 15_000) do
    deadline = System.monotonic_time(:millisecond) + ms
    wait(room, check, what, deadline)
  end

  defp wait(room, check, what, deadline) do
    left = deadline - System.monotonic_time(:millisecond)

    receive do
      {:mac_directory, ^room, {:ok, listing}} ->
        if check.(listing), do: listing, else: wait(room, check, what, deadline)

      {:mac_directory, ^room, _other} ->
        wait(room, check, what, deadline)
    after
      max(left, 0) -> fail!("no listing with #{what}")
    end
  end
end

code = dir |> Path.join("code.txt") |> File.read!() |> String.trim()

pairing =
  case Directory.from_text(code) do
    {:ok, pairing} -> pairing
    other -> Interop.fail!("the TS host's pairing code didn't read: #{inspect(other)}")
  end

words = Directory.check_words(pairing.link, pairing.public_key) |> Enum.join(" · ")
expected = dir |> Path.join("words.txt") |> File.read!() |> String.trim()
if words != expected, do: Interop.fail!("check words: phone #{words}, host #{expected}")
if pairing.fallbacks == [], do: Interop.fail!("the pairing code has no fallback relay")
Interop.ok("pairing code read, check words match (#{length(pairing.fallbacks)} fallback relay)")

room = pairing.link.room_id
{:ok, client} = MacDirectory.start_link({pairing, self(), [retry: 1_000, switch_ms: 2_000]})

first = Interop.listing(room, fn l -> l.sessions != [] end, "the shared session")
[session] = first.sessions
if session.title != "Interop session", do: Interop.fail!("session title #{inspect(session.title)}")
if session.agent != "omp", do: Interop.fail!("session agent #{inspect(session.agent)}")
if first.agents != ["omp"], do: Interop.fail!("agents #{inspect(first.agents)}")
if not Link.writable?(session.link), do: Interop.fail!("the session's link can't prompt")
saved = Enum.find(first.stopped, &(&1.title == "Saved interop work"))
if saved == nil, do: Interop.fail!("no saved session offered: #{inspect(first.stopped)}")
[folder | _] = first.folders
if first.push != [:android, :ios], do: Interop.fail!("push platforms #{inspect(first.push)}")
if first.name != "Interop", do: Interop.fail!("name #{inspect(first.name)}")
Interop.ok("signed listing: 1 shared session with a control link, #{length(first.stopped)} saved, #{length(first.folders)} folders")

MacDirectory.push_token(client, :android, "interop-token-1")
# A finished run: busy true, then false.
list_path = Path.join(dir, "list.json")
File.write!(list_path, String.replace(File.read!(list_path), ~s("busy":true), ~s("busy":false)))
done = Interop.listing(room, fn l -> Enum.any?(l.notices, &(&1.kind == :done)) end, "a done notice")
notice = Enum.find(done.notices, &(&1.kind == :done))
if notice.title != "Interop session", do: Interop.fail!("notice title #{inspect(notice.title)}")
Interop.ok("done notice listed")

pushes = Path.join(dir, "pushes.jsonl")

Interop.file_has(pushes, "interop-token-1", "the push relay got no push for the registered token")

push = pushes |> File.read!() |> String.split("\n", trim: true) |> List.last() |> JSON.decode!()

if push["platform"] != "android" or push["data"]["kind"] != "done" or push["data"]["machine"] != room,
  do: Interop.fail!("push #{inspect(Map.delete(push, "token"))}")

Interop.ok("push token registered, the notice pushed through the relay")

MacDirectory.resume(client, saved.sid)

Interop.listing(room, fn l -> Enum.any?(l.stopped, &(&1.sid == saved.sid and &1.starting)) end, "the resumed session starting")

started = Path.join(dir, "started.txt")
Interop.file_has(started, "--resume #{saved.sid}", "omp wasn't started to resume")
Interop.ok("resume started omp headless (no Rex)")

sid = "0b6f5d1e-1111-4222-8333-#{:rand.uniform(899_999_999_999) + 100_000_000_000}"
MacDirectory.new_session(client, sid, folder.path, "Say hi", "omp")
Interop.listing(room, fn l -> Enum.any?(l.new, &(&1.sid == sid and &1.starting)) end, "the new session starting")
Interop.file_has(started, "--session-id #{sid}", "omp wasn't started new")
Interop.ok("new session started in #{folder.path}")

# The main relay stops: the phone moves to the fallback, where the host holds the room too.
{_, 0} = System.cmd("kill", [dir |> Path.join("relay.pid") |> File.read!() |> String.trim()])

receive do
  {:mac_directory, ^room, {:relay, "127.0.0.1", true}} -> :ok
after
  20_000 -> Interop.fail!("the phone didn't move to the fallback relay")
end

Interop.listing(room, fn l -> l.sessions != [] end, "the list on the fallback relay")
Interop.ok("the main relay stopped: the phone moved to the fallback and lists there")

MacDirectory.stop(client)
IO.puts("INTEROP OK")
