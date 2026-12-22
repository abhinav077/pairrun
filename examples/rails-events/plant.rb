# Plants for pairrun's CI (spec §13 M34), as the code changes a developer would make:
#
#   ruby plant.rb n-plus-one     # the list loads each event's venue on its own
#   ruby plant.rb slow-handler   # the list is ranked by a slow scoring loop
#
# Run it on a branch, then commit: pairrun should name the changed lines.

SCORED = <<-'RUBY'
    @events = Event.includes(:venue).order(:id).limit(30).sort_by { |event| score(event.name) }
  end

  def show
    @event = Event.find(params[:id])
  end

  private
    # How well a name matches the reader's taste, one letter at a time.
    def score(name)
      total = 0
      120_000.times { |turn| total = (total * 31 + name.getbyte(turn % name.bytesize)) % 1_000_003 }
      total
    end
end
RUBY

PLANTS = {
  "n-plus-one" => [ "Event.includes(:venue).order(:id)", "Event.order(:id)" ],
  "slow-handler" => [ <<-'RUBY', SCORED ]
    @events = Event.includes(:venue).order(:id).limit(30)
  end

  def show
    @event = Event.find(params[:id])
  end
end
  RUBY
}

file = File.join(__dir__, "app/controllers/events_controller.rb")
if ARGV.empty? || !(ARGV - PLANTS.keys).empty?
  abort "Usage: ruby plant.rb <#{PLANTS.keys.join("|")}>..."
end
text = File.read(file)
ARGV.each do |name|
  find, replace = PLANTS.fetch(name)
  abort "#{name}: expected the text once in events_controller.rb: #{find}" unless text.scan(find).size == 1
  text = text.sub(find) { replace }
end
File.write(file, text)
