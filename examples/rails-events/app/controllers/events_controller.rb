class EventsController < ApplicationController
  def index
    @events = Event.includes(:venue).order(:id).limit(30)
  end

  def show
    @event = Event.find(params[:id])
  end
end
