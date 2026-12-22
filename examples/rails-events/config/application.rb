require_relative "boot"

require "rails"
require "active_model/railtie"
require "active_job/railtie" # Solid Cache clears old entries in a job
require "active_record/railtie"
require "action_controller/railtie"
require "action_view/railtie"

Bundler.require(*Rails.groups)

module RailsEvents
  class Application < Rails::Application
    config.load_defaults 8.1
    config.generators.system_tests = nil
  end
end
